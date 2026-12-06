// 第五次進度報告驗證項目：任務審核 → 綠點入帳 → 商品兌換，
// 以及重複發點、餘額不足、角色權限、機構專屬專案與小農進度回報。
// 用法：先 `npm run dev`，再執行 `node tests/point-flow-local.mjs`。
import assert from "node:assert/strict";

const baseUrl = process.env.GFES_TEST_URL ?? "http://localhost:4310";

async function login(role, email, password) {
  const response = await fetch(`${baseUrl}/api/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role, email, password }),
  });
  const data = await response.json();
  assert.equal(response.status, 200, `${role} login failed: ${JSON.stringify(data)}`);
  return { role, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "", csrf: data.csrfToken };
}

async function action(session, name, payload = {}) {
  const response = await fetch(`${baseUrl}/api/platform`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: session.cookie, "x-gfes-csrf": session.csrf, "x-gfes-role": session.role },
    body: JSON.stringify({ ...payload, action: name }),
  });
  return { status: response.status, data: await response.json() };
}

async function snapshot(session) {
  const response = await fetch(`${baseUrl}/api/platform`, { headers: { cookie: session.cookie, "x-gfes-role": session.role } });
  assert.equal(response.status, 200);
  return response.json();
}

const consumer = await login("consumer", "consumer001", "12345678");
const farmer = await login("farmer", "farmer001", "12345678");
const institution = await login("institution", "institution001", "12345678");
const admin = await login("admin", "admin001", "13245678");

// 1. 任務審核 → 綠點入帳（同一份證明重複上傳不會重複發點）
const before = (await snapshot(consumer)).consumer.points;
const proof = new Blob([`%PDF-1.4\n% GFES point-flow test ${Date.now()}\n%%EOF\n`], { type: "application/pdf" });
async function uploadProof() {
  const form = new FormData();
  form.set("actionType", "reusable_cup");
  form.set("note", "自動化測試：環保杯");
  form.set("file", proof, "cup-proof.pdf");
  const response = await fetch(`${baseUrl}/api/uploads`, { method: "POST", headers: { cookie: consumer.cookie, "x-gfes-csrf": consumer.csrf, "x-gfes-role": "consumer" }, body: form });
  return response.json();
}
const upload = await uploadProof();
assert.ok(upload.submissionId, `upload failed: ${JSON.stringify(upload)}`);
const duplicateUpload = await uploadProof();
assert.equal(duplicateUpload.duplicate, true, "same proof file must not create a second submission");
const premature = await action(admin, "admin_review_action_submission", { submissionId: upload.submissionId, decision: "approved", reviewNote: "未查看即核准" });
assert.equal(premature.status, 400, "approval without viewing the proof must be blocked");
assert.equal((await action(admin, "admin_mark_action_submission_viewed", { submissionId: upload.submissionId })).status, 200);
assert.equal((await action(admin, "admin_review_action_submission", { submissionId: upload.submissionId, decision: "approved", reviewNote: "測試核准" })).status, 200);
const again = await action(admin, "admin_review_action_submission", { submissionId: upload.submissionId, decision: "approved", reviewNote: "重複核准" });
assert.equal(again.data.duplicate, true, "re-approving must not issue points twice");
const afterApprove = (await snapshot(consumer)).consumer.points;
assert.equal(afterApprove - before, 10, "approved cup action must add exactly 10 points");

// 2. 管理員發送測試綠點
assert.equal((await action(admin, "admin_send_points", { profileId: "consumer-001", points: 500 })).status, 200);
const afterGrant = (await snapshot(consumer)).consumer.points;
assert.equal(afterGrant - afterApprove, 500);

// 3. 商品兌換：消費者扣點、小農入點
const farmerBefore = (await snapshot(farmer)).farmer.points;
const shipping = { recipientName: "測試收件人", recipientPhone: "0912345678", postalCode: "106", shippingCity: "台北市", shippingDistrict: "大安區", shippingAddress: "測試地址 1 號" };
const redeem = await action(consumer, "redeem_product", { productId: "leafy-box", quantity: 1, ...shipping });
assert.equal(redeem.status, 200, JSON.stringify(redeem.data));
const afterRedeem = (await snapshot(consumer)).consumer.points;
const product = (await snapshot(consumer)).productsForConsumer.find((item) => item.id === "leafy-box");
assert.equal(afterGrant - afterRedeem, product.points, "consumer balance must drop by the product price");
assert.equal((await snapshot(farmer)).farmer.points - farmerBefore, product.points, "farmer must receive the redeemed points");

// 4. 餘額不足會被拒絕，且不會改變餘額
const tooMany = await action(consumer, "redeem_product", { productId: "leafy-box", quantity: 100, ...shipping });
assert.equal(tooMany.status, 400);
assert.match(tooMany.data.error, /綠點不足|庫存不足|上限/);
assert.equal((await snapshot(consumer)).consumer.points, afterRedeem, "rejected redemption must not change the balance");

// 5. 角色權限
for (const [session, name, payload] of [
  [consumer, "claim_project", { projectId: "solar-cold" }],
  [farmer, "claim_project", { projectId: "solar-cold" }],
  [institution, "submit_project_update", { projectId: "water", progress: 10, note: "越權" }],
  [consumer, "admin_send_points", { profileId: "consumer-001", points: 1 }],
  [farmer, "redeem_product", { productId: "leafy-box", ...shipping }],
]) {
  const result = await action(session, name, payload);
  assert.ok([401, 403].includes(result.status), `${session.role} → ${name} must be blocked, got ${result.status}`);
}
const othersProject = await action(farmer, "submit_project_update", { projectId: "rice", progress: 10, note: "他人專案" });
assert.equal(othersProject.status, 400, "farmer must not report progress on another farmer's project");

// 6. 機構專屬專案 → 小農回報進度 → 機構看得到
const institutionView = await snapshot(institution);
assert.ok(institutionView.kpis.issuedPoints > 0, "institution must see KPI aggregates");
const target = institutionView.claimableProjects[0];
if (target) {
  assert.equal((await action(institution, "claim_project", { projectId: target.id })).status, 200);
  assert.equal((await action(institution, "claim_project", { projectId: target.id })).data.duplicate, true);
}
const own = (await snapshot(farmer)).projects.find((item) => item.institutionId);
assert.ok(own, "seed farmer should own a sponsored project");
assert.equal((await action(farmer, "submit_project_update", { projectId: own.id, progress: 60, note: "自動化測試：管線完成六成" })).status, 200);
const updated = await snapshot(institution);
assert.ok(updated.projectUpdates.some((item) => item.projectId === own.id && item.progress === 60), "institution must see the farmer's progress update");
assert.ok(updated.projects.some((item) => item.id === own.id), "sponsored project must appear for its institution");

console.log("point-flow-local: all checks passed");
