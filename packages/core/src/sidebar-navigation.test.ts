import test from "node:test";
import assert from "node:assert/strict";
import {
  SIDEBAR_MODULES,
  VISIBLE_SIDEBAR_MODULES,
  isSidebarModule,
} from "./sidebar-navigation.js";

test("可选业务模块收敛为两个核心模块", () => {
  assert.deepEqual(VISIBLE_SIDEBAR_MODULES, ["rongjing", "zhifa"]);
  assert.equal(SIDEBAR_MODULES.rongjing, "笔记制作");
  assert.equal(SIDEBAR_MODULES.zhifa, "发布管理");
});

test("isSidebarModule 仅接受现役业务模块标识", () => {
  assert.equal(isSidebarModule("rongjing"), true);
  assert.equal(isSidebarModule("zhifa"), true);
  assert.equal(isSidebarModule("research"), false);
  assert.equal(isSidebarModule("products"), false);
  assert.equal(isSidebarModule("knowledge"), false);
  assert.equal(isSidebarModule("history"), false);
  assert.equal(isSidebarModule("textTools"), false);
  assert.equal(isSidebarModule(null), false);
});
