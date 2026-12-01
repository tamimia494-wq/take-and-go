"use client";

import { useState } from "react";
import { MessagesSquare } from "lucide-react";
import { api } from "./admin-kit";

// The newest group messages the bot received and what the system made of each one, to find where recording stopped.

type RecentMessage = {
  id: string;
  at: string;
  sender: string;
  type: string;
  text: string | null;
  reaction: string | null;
  quotedId: string | null;
  fromMe: boolean;
  hasMention: boolean;
  deleted: boolean;
  job: { priceDinars: number; status: string; sourceSenderPhone: string | null } | null;
  reply: { status: string; approvedAt: string | null; senderPhone: string; captainId: string | null } | null;
  event: { status: string; attempts: number; error: string | null } | null;
};

const REPLY_STATUS: Record<string, string> = { PENDING: "بانتظار 👍", PROCESSING: "قيد الخصم", CHARGED: "انخصمت ✅", REJECTED: "مرفوض", CANCELED: "ملغي" };

function verdict(message: RecentMessage): { label: string; tone: "ok" | "warn" | "bad" | "muted" } {
  if (message.event?.status === "FAILED") return { label: `فشلت المعالجة: ${message.event.error ?? ""}`, tone: "bad" };
  if (message.event?.status === "PENDING" && message.event.error) return { label: `بانتظار إعادة المحاولة (${message.event.attempts}): ${message.event.error}`, tone: "warn" };
  if (message.job) return { label: `طلب مسجل · ${message.job.priceDinars} د.أ · ${message.job.status === "CHARGED" ? "انخصمت عمولته ✅" : message.job.status}`, tone: "ok" };
  if (message.reply) return { label: `رد مسجل · ${REPLY_STATUS[message.reply.status] ?? message.reply.status}${message.reply.approvedAt ? " · عليه 👍 صاحب الطلب" : ""}${message.reply.captainId ? "" : " · الرقم مش مسجل ككابتن"}`, tone: message.reply.status === "CHARGED" ? "ok" : "warn" };
  if (message.type === "reactionMessage") return { label: `تفاعل ${message.reaction ?? ""}`, tone: "muted" };
  if (message.hasMention && message.quotedId) return { label: "رد فيه منشن · ما بنحسب", tone: "muted" };
  if (message.quotedId) return { label: "رد على رسالة مش طلب مسجل", tone: "warn" };
  if (!message.text) return { label: "مش نص (صورة/صوت/ملصق)", tone: "muted" };
  return { label: "مش طلب (ما فيه سعر)", tone: "muted" };
}

const TONES = { ok: "#137333", warn: "#b26a00", bad: "#c0392b", muted: "#65738a" };

export function RecentMessagesPanel({ token }: { token: string }) {
  const [data, setData] = useState<{ link: { status: string; code: number | null; error: string | null }; messages: RecentMessage[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      setData(await api("/admin/whatsapp/recent-messages", token));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر تحميل الرسائل.");
    } finally {
      setLoading(false);
    }
  }

  const messagesById = new Map(data?.messages.map((message) => [message.id, message] as const) ?? []);

  return (
    <article className="panel" style={{ gridColumn: "1 / -1" }}>
      <div className="panel-heading">
        <span className="panel-icon"><MessagesSquare size={19} /></span>
        <div><h2>آخر رسائل الجروب عند البوت</h2><p>آخر 60 رسالة وتفاعل محفوظ، بما فيها علامات 👍/❤️ التي يرسلها رقم البوت، مع الرسالة المستهدفة.</p></div>
      </div>
      <button type="button" className="button primary full" disabled={loading} onClick={() => void load()}>{loading ? "جارٍ التحميل..." : "عرض آخر الرسائل"}</button>
      {error && <p className="error-message" role="alert">{error}</p>}
      {data && (
        <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
          <div className="hint">حالة الربط: {data.link.status}{data.link.code ? ` · رمز ${data.link.code}` : ""}{data.link.error ? ` · ${data.link.error}` : ""}</div>
          {data.messages.map((message) => {
            const result = verdict(message);
            const target = message.quotedId ? messagesById.get(message.quotedId) : undefined;
            return (
              <div key={message.id} style={{ border: "1px solid #e1e6ef", borderRadius: 12, padding: "8px 10px", display: "grid", gap: 3, opacity: message.deleted ? 0.55 : 1 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 12, color: "#65738a" }}>
                  <bdi dir="ltr">{message.sender.split("@")[0]}{message.fromMe ? " · البوت" : ""}</bdi>
                  <span>{new Date(message.at).toLocaleString("ar-JO", { timeZone: "Asia/Amman" })}{message.deleted ? " · محذوفة" : ""}</span>
                </div>
                {message.text && <div style={{ whiteSpace: "pre-wrap", fontSize: 14 }}>{message.text}</div>}
                {message.type === "reactionMessage" && message.quotedId && (
                  <div style={{ fontSize: 12, color: "#65738a" }}>
                    الهدف: {target?.text ?? (target ? "رسالة غير نصية" : message.quotedId)}
                  </div>
                )}
                <div style={{ fontWeight: 700, fontSize: 13, color: TONES[result.tone] }}>{result.label}</div>
              </div>
            );
          })}
          {!data.messages.length && <div className="empty">ما في ولا رسالة محفوظة.</div>}
        </div>
      )}
    </article>
  );
}
