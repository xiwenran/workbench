import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ProjectSummaryCard } from "./ProjectSummaryCard.js";

test("ProjectSummaryCard omits stats block when all counts are empty", () => {
  const html = renderToStaticMarkup(
    <ProjectSummaryCard
      projectName="测试项目"
      stage="empty"
      counts={{
        normalizedChars: 0,
        translatedChars: 0,
        visualCount: 0,
        exported: false
      }}
    />
  );

  assert.equal(html.includes("studio-summary-card__stats"), false);
});

test("ProjectSummaryCard renders stats block when at least one count exists", () => {
  const html = renderToStaticMarkup(
    <ProjectSummaryCard
      projectName="测试项目"
      stage="normalized"
      counts={{
        normalizedChars: 128,
        translatedChars: 0,
        visualCount: 0,
        exported: false
      }}
    />
  );

  assert.equal(html.includes("studio-summary-card__stats"), true);
  assert.equal(html.includes("整理字数"), true);
});
