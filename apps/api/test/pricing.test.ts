import assert from "node:assert/strict";
import test from "node:test";
import { calculateCommissionFils, extractPriceAfterLabel } from "../src/pricing";

test("extracts the amount following supported Arabic price labels", () => {
  assert.equal(extractPriceAfterLabel("سعر 25 راكب"), 25);
  assert.equal(extractPriceAfterLabel("السعر: ٧ أوردر"), 7);
  assert.equal(extractPriceAfterLabel("مطلوب توصيل، سعر: ۱۲"), 12);
  assert.equal(extractPriceAfterLabel("أجرة 15"), 15);
  assert.equal(extractPriceAfterLabel("اجاره: ١٠"), 10);
  assert.equal(extractPriceAfterLabel("التوصيل ٢٠"), 20);
  assert.equal(extractPriceAfterLabel("السعر د 5"), 5);
  assert.equal(extractPriceAfterLabel("السعر د.أ ٥"), 5);
  assert.equal(extractPriceAfterLabel("السعر 5 د"), 5);
  assert.equal(extractPriceAfterLabel("حسابه: ٥"), 5);
  assert.equal(extractPriceAfterLabel("سعر 0"), null);
  assert.equal(extractPriceAfterLabel("السعر د"), null);
});

test("reads a number right after راكب or اوردر as the price when no label is written", () => {
  assert.equal(extractPriceAfterLabel("اوردر 5"), 5);
  assert.equal(extractPriceAfterLabel("أوردر ٧"), 7);
  assert.equal(extractPriceAfterLabel("الاوردر: 6"), 6);
  assert.equal(extractPriceAfterLabel("اوردرين 10"), 10);
  assert.equal(extractPriceAfterLabel("اوردر بـ8"), 8);
  assert.equal(extractPriceAfterLabel("راكب 25 د.أ"), 25);
  assert.equal(extractPriceAfterLabel("راكبين 12"), 12);
  assert.equal(extractPriceAfterLabel("من الجبيهة للصويفية راكب 4"), 4);
  // An explicit label still wins over the number after the word.
  assert.equal(extractPriceAfterLabel("راكب 2 سعر 9"), 9);
  // A number before the word, a phone number after it, or no number at all is not a price.
  assert.equal(extractPriceAfterLabel("2 راكب"), null);
  assert.equal(extractPriceAfterLabel("راكب 0797907580"), null);
  assert.equal(extractPriceAfterLabel("اوردر من مطعم"), null);
  assert.equal(extractPriceAfterLabel("مراكب 5"), null);
  assert.equal(extractPriceAfterLabel("اوردر 0"), null);
});

test("reads a trailing currency amount on a route as its price", () => {
  assert.equal(extractPriceAfterLabel("بنت مع بنات من الجامعه الاردنيه للراهبات 5 ليرات"), 5);
  assert.equal(extractPriceAfterLabel("من عمان الى اربد ٧ دنانير"), 7);
  assert.equal(extractPriceAfterLabel("من عمان للزرقاء 5 ورقات"), 5);
  assert.equal(extractPriceAfterLabel("دفعت 5 ليرات"), null);
  assert.equal(extractPriceAfterLabel("استلمت 5 ورقات"), null);
});

test("reads توصيل exactly like سعر, with attached letters and separators", () => {
  for (const label of ["سعر", "توصيل", "أجرة"]) {
    assert.equal(extractPriceAfterLabel(`${label} 5`), 5, label);
    assert.equal(extractPriceAfterLabel(`و${label} 6`), 6, label);
    assert.equal(extractPriceAfterLabel(`بال${label} 7`), 7, label);
    assert.equal(extractPriceAfterLabel(`${label} بـ8`), 8, label);
    assert.equal(extractPriceAfterLabel(`${label}=9`), 9, label);
  }
  assert.equal(extractPriceAfterLabel("توصيله ١٠"), 10);
  assert.equal(extractPriceAfterLabel("سعر التوصيل 7"), 7);
  assert.equal(extractPriceAfterLabel("حساب 0797907580"), null);
  assert.equal(extractPriceAfterLabel("وصلت 5"), null);
});

test("charges one commission per full five dinars, at least one", () => {
  assert.equal(calculateCommissionFils([1], 750), 750);
  assert.equal(calculateCommissionFils([4], 750), 750);
  assert.equal(calculateCommissionFils([5], 750), 750);
  assert.equal(calculateCommissionFils([9], 750), 750);
  assert.equal(calculateCommissionFils([10], 750), 1500);
  assert.equal(calculateCommissionFils([14], 750), 1500);
  assert.equal(calculateCommissionFils([15], 750), 2250);
  assert.equal(calculateCommissionFils([19], 750), 2250);
  assert.equal(calculateCommissionFils([20], 750), 3000);
  assert.equal(calculateCommissionFils([24], 1000), 4000);
  assert.equal(calculateCommissionFils([7, 12], 750), 2250);
});
