import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canvasVendorState } from "../src/canvas-supervisor.js";

function vendorRoot(entry: string | null, ui: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "canvas-vendor-"));
  const dist = join(
    root, "vendor", "infinite-canvas", "node_modules",
    "@basketikun", "infinite-canvas", "dist",
  );
  mkdirSync(join(dist, "ui"), { recursive: true });
  if (entry !== null) writeFileSync(join(dist, "index.js"), entry);
  if (ui !== null) writeFileSync(join(dist, "ui", "index.html"), ui);
  return root;
}

test("canvas vendor 完整性：入口与 ui 都非空才 ok", () => {
  assert.equal(canvasVendorState(vendorRoot("x", "<html>")).ok, true);
  const noUi = canvasVendorState(vendorRoot("x", null));
  assert.equal(noUi.ok, false);
  assert.match(noUi.reason, /界面缺失或为空/);
  const emptyUi = canvasVendorState(vendorRoot("x", ""));
  assert.equal(emptyUi.ok, false);
  const noEntry = canvasVendorState(vendorRoot(null, "<html>"));
  assert.equal(noEntry.ok, false);
  assert.match(noEntry.reason, /入口缺失或为空/);
});
