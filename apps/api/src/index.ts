import "dotenv/config";
import cors from "cors";
import express from "express";
import cron from "node-cron";
import { config } from "./config";
import { prisma } from "./db";
import { chargeWeeklyFloor, chargeWeeklyFloorIfDue } from "./accounting";
import { repairCommissions } from "./commission-repair";
import { syncGroupMembership } from "./group-removal";
import { ensureWhatsAppSocket, onSocketGroupMessage, onSocketHistorySynced, stopWhatsAppSocket } from "./whatsapp-socket";
import { router } from "./routes";
import { pruneGroupMessages } from "./message-store";
import { enqueueIncomingWebhook, replayRecentMessages, retryPendingWhatsAppEvents, sweepUnauthorizedMessages } from "./whatsapp";

const app = express();
// Each *_APP_URL may list several origins separated by commas (e.g. a Railway domain plus a custom domain).
const allowedOrigins = [config.captainAppUrl, config.adminAppUrl, config.customerAppUrl]
  .flatMap((value) => value.split(","))
  .map((value) => value.trim().replace(/\/$/, ""))
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error("Origin is not allowed by CORS."));
  },
  credentials: false
}));
app.use("/api/captain/topup", express.json({ limit: "6mb" }));
app.use(express.json({ limit: "256kb" }));
app.use("/api", router);

app.get("/", (_req, res) => res.json({ service: "take-and-go-api", status: "ok" }));

// Group messages older than 3 days are no longer needed for recovery.
cron.schedule("17 * * * *", () => {
  void pruneGroupMessages().catch((error: unknown) => {
    console.error("Pruning stored WhatsApp messages failed:", error);
  });
});

cron.schedule("59 23 * * 4", () => {
  void chargeWeeklyFloor().catch((error: unknown) => {
    console.error("Weekly group-floor deduction failed:", error);
  });
}, { timezone: config.timezone });

// Charges owner-liked replies that were never charged and completes missing commission entries.
let commissionRepairRunning = false;
cron.schedule("*/5 * * * *", () => {
  if (commissionRepairRunning) return;
  commissionRepairRunning = true;
  void repairCommissions()
    .then((result) => {
      if (result.likedCharged.length || result.entriesCreated) {
        console.info(`Commission repair: charged ${result.likedCharged.length} liked replies, added ${result.entriesCreated} missing entries.`);
      }
      if (result.historyError) console.warn("Commission repair could not read group history:", result.historyError);
    })
    .catch((error: unknown) => {
      console.error("Scheduled commission repair failed:", error);
    })
    .finally(() => {
      commissionRepairRunning = false;
    });
});

// Deletes messages from inactive or low-balance accounts that slipped past live processing.
let sweepRunning = false;
cron.schedule("* * * * *", () => {
  if (sweepRunning) return;
  sweepRunning = true;
  void sweepUnauthorizedMessages()
    .then(({ deleted }) => {
      if (deleted) console.info(`Unauthorized message sweep deleted ${deleted} messages.`);
    })
    .catch((error: unknown) => {
      console.error("Unauthorized message sweep failed:", error);
    })
    .finally(() => {
      sweepRunning = false;
    });
});

// Every minute: removes members whose account is not active or whose balance is 0 (while the admin has it on),
// and adds back the ones the system removed as soon as they are eligible again.
cron.schedule("* * * * *", () => {
  void syncGroupMembership()
    .then((run) => {
      if (run?.removed.length) console.info(`Group removal removed ${run.removed.length} members.`);
      if (run?.failed.length) console.warn("Group removal could not remove:", run.failed);
      if (run?.added.length) console.info(`Group sync added back ${run.added.length} members.`);
      if (run?.addFailed.length) console.warn("Group sync could not add back:", run.addFailed);
      if (run?.error) console.warn("Group removal failed:", run.error);
    })
    .catch((error: unknown) => {
      console.error("Group removal failed:", error);
    });
});

cron.schedule("* * * * *", () => {
  void retryPendingWhatsAppEvents().catch((error: unknown) => {
    console.error("Pending WhatsApp message retry failed:", error);
  });
});

void chargeWeeklyFloorIfDue().catch((error: unknown) => {
  console.error("Weekly group-floor catch-up failed:", error);
});

// Group messages from the linked WhatsApp socket are stored and processed through the message inbox.
onSocketGroupMessage(enqueueIncomingWebhook);
// Missed messages that WhatsApp sends as history are recovered and charged once the batch stops arriving.
let historyRecoveryTimer: NodeJS.Timeout | null = null;
onSocketHistorySynced(() => {
  if (historyRecoveryTimer) clearTimeout(historyRecoveryTimer);
  historyRecoveryTimer = setTimeout(() => {
    historyRecoveryTimer = null;
    void repairCommissions(5000)
      .then((result) => console.info(
        `History commission recovery: ${result.history?.jobsRecorded ?? 0} jobs, ${result.history?.repliesRecorded ?? 0} replies, ` +
        `${result.history?.approvalsRecorded ?? 0} likes recovered; charged ${result.likedCharged.length}.`
      ))
      .catch((error: unknown) => console.error("History commission recovery failed:", error));
  }, 30_000);
});
// Restores the saved WhatsApp session now, and every minute after that whenever the link is down.
const keepWhatsAppLinked = () => {
  void ensureWhatsAppSocket().catch((error: unknown) => {
    console.error("Could not restore the WhatsApp socket session:", error);
  });
};
keepWhatsAppLinked();
cron.schedule("* * * * *", keepWhatsAppLinked);

const server = app.listen(config.port, () => {
  console.log(`Take & Go API listening on port ${config.port}`);
  // Recover group messages that arrived while the service was restarting.
  setTimeout(() => {
    void replayRecentMessages(20).catch((error: unknown) => {
      console.error("Startup chat history replay failed:", error);
    });
  }, 5_000);
  // Rebuild orders, replies and likes still in the group history that never reached the database, then charge them.
  setTimeout(() => {
    void repairCommissions(1000)
      .then((result) => {
        console.info(
          `Startup commission recovery: ${result.history?.jobsRecorded ?? 0} jobs, ${result.history?.repliesRecorded ?? 0} replies, ` +
          `${result.history?.approvalsRecorded ?? 0} likes recovered; charged ${result.likedCharged.length}, added ${result.entriesCreated} entries.`
        );
        if (result.historyError) console.warn("Startup commission recovery could not read group history:", result.historyError);
      })
      .catch((error: unknown) => {
        console.error("Startup commission recovery failed:", error);
      });
  }, 30_000);
});

async function shutdown(): Promise<void> {
  // Let go of the WhatsApp session first so the new server takes it over cleanly.
  stopWhatsAppSocket();
  server.close();
  await prisma.$disconnect();
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
