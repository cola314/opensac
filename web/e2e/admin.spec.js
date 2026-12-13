const { test, expect } = require("@playwright/test");

// 서버 상태를 공유하므로 직렬 실행. 각 프로젝트마다 다른 월을 쓴다.
test.describe.configure({ mode: "serial" });
const MONTH = { desktop: "2026-06", iphone13: "2026-07", pixel7: "2026-08" };

async function noHorizontalScroll(page) {
  const [sw, cw] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  expect(sw).toBeLessThanOrEqual(cw + 1);
}

test("공개 페이지는 그대로, 가로 스크롤 없음", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("body")).toContainText("SAC Classical Finder");
  await noHorizontalScroll(page);
});

test("월 업데이트: 실행 → 미리보기 → 반영 → 롤백", async ({ page }, info) => {
  const month = MONTH[info.project.name];
  page.on("dialog", (d) => d.accept());
  await page.goto("/admin/");
  await page.fill("#month", month);
  await page.click("#start");
  await expect(page.locator("#jobStatus")).toContainText("실행 중");
  await expect(page.locator("#previewBox")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#counts")).toContainText("전체 공연");
  await expect(page.locator("#log")).not.toContainText("deadbeef");
  await expect(page.locator("#diff")).toContainText("추가된 공연 (3)");
  // 새로고침해도 미리보기 유지
  await page.reload();
  await expect(page.locator("#previewBox")).toBeVisible();
  await noHorizontalScroll(page);
  await page.click("#publish");
  await expect(page.locator("#jobStatus")).toContainText("반영 완료");
  const n = (await (await page.request.get("/api/concerts")).json()).length;
  await page.click(".tab[data-tab=history]");
  await page.locator("#versions button").first().click();
  await expect.poll(async () => (await (await page.request.get("/api/concerts")).json()).length).toBe(n - 3);
});

test("공연 수정: 곡 편집·숨김 → 월 업데이트 후에도 유지 → 되돌리기", async ({ page }, info) => {
  page.on("dialog", (d) => d.accept());
  await page.goto("/admin/#concerts");
  await page.fill("#fQ", "기존 공연 2");
  await expect(page.locator("#concertList button")).toHaveCount(1);
  await expect(page.locator("#concertList")).toContainText("기존 공연 2");
  await page.locator("#concertList button").first().click();
  await expect(page.locator("#detail")).toBeVisible();
  if (info.project.name !== "desktop") await expect(page.locator("#fQ")).toBeHidden(); // 좁은 화면: 목록 → 상세 전환
  const title = `<b>수정곡 ${info.project.name}</b>`;
  await page.click("#addPiece");
  const last = page.locator("#pieces li").last();
  await last.locator("input").nth(0).fill("베토벤");
  await last.locator("input").nth(1).fill(title);
  await last.locator("button[aria-label=위로]").click();
  await page.fill("#f_performers", "홍길동 (피아노)");
  await page.click("#save");
  await expect(page.locator("#saveMsg")).toContainText("저장됨");
  await noHorizontalScroll(page);
  // 버튼 터치 영역 ≥44px, 입력 폰트 ≥16px
  const small = await page.evaluate(() => [...document.querySelectorAll("#tab-concerts button, #tab-concerts input")]
    .filter((e) => e.offsetParent).filter((e) => e.getBoundingClientRect().height < 44 || (e.tagName === "INPUT" && parseFloat(getComputedStyle(e).fontSize) < 16)).length);
  expect(small).toBe(0);
  let c = (await (await page.request.get("/api/concerts")).json()).find((x) => x.name === "기존 공연 2");
  expect(c.pieces.map((p) => p.title)).toContain(title);
  // HTML 이 해석되지 않고 텍스트로 보임
  await expect(page.locator("#pieces b")).toHaveCount(0);

  // 월 업데이트 후에도 유지
  await page.click(".tab[data-tab=update]");
  const month = { desktop: "2026-09", iphone13: "2026-10", pixel7: "2026-11" }[info.project.name];
  await page.fill("#month", month);
  await page.click("#start");
  await expect(page.locator("#previewBox")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#counts")).toContainText("수동 수정 적용");
  await page.click("#publish");
  await expect(page.locator("#jobStatus")).toContainText("반영 완료");
  c = (await (await page.request.get("/api/concerts")).json()).find((x) => x.name === "기존 공연 2");
  expect(c.pieces.map((p) => p.title)).toContain(title);
  expect(c.performers).toBe("홍길동 (피아노)");

  // 숨김
  await page.click(".tab[data-tab=concerts]");
  if (await page.locator("#back").isVisible()) await page.click("#back"); // 모바일: 상세 → 목록
  await page.fill("#fQ", "기존 공연 3");
  await expect(page.locator("#concertList button")).toHaveCount(1);
  await expect(page.locator("#concertList")).toContainText("기존 공연 3");
  await page.locator("#concertList button").first().click();
  await page.click("#toggleHide");
  await expect(page.locator("#saveMsg")).toContainText("숨김");
  expect((await (await page.request.get("/api/concerts")).json()).some((x) => x.name === "기존 공연 3")).toBe(false);

  // 되돌리기 (숨김 취소)
  await page.click(".tab[data-tab=history]");
  await expect(page.locator("#audit")).toContainText("숨김");
  await page.locator("#audit tbody button").first().click();
  await expect.poll(async () => (await (await page.request.get("/api/concerts")).json()).some((x) => x.name === "기존 공연 3")).toBe(true);
});

test("작곡가 병합", async ({ page }) => {
  page.on("dialog", (d) => d.accept());
  await page.goto("/admin/#composers");
  const to = `Ludwig van Beethoven`;
  await page.fill("#rFrom", "베토벤");
  await page.fill("#rTo", to);
  await page.click("#rename");
  await expect(page.locator("#composerTable")).toContainText(`베토벤 → ${to}`);
  const comps = await (await page.request.get("/api/composers")).json();
  expect(comps.some((x) => x.name === "베토벤")).toBe(false);
  await noHorizontalScroll(page);
});
