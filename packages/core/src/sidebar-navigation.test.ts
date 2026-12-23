import test from "node:test";
import assert from "node:assert/strict";
import {
  SIDEBAR_MODULES,
  VISIBLE_SIDEBAR_MODULES,
  isSidebarModule,
} from "./sidebar-navigation.js";

test("可选业务模块收敛为四个精简模块", () => {
  assert.deepEqual(VISIBLE_SIDEBAR_MODULES, ["rongjing", "zhifa", "products", "research"]);
  assert.equal(SIDEBAR_MODULES.rongjing, "笔记制作");
  assert.equal(SIDEBAR_MODULES.zhifa, "发布管理");
  assert.equal(SIDEBAR_MODULES.products, "商品与网盘");
  assert.equal(SIDEBAR_MODULES.research, "运营数据");
});

test("isSidebarModule 仅接受现役业务模块标识", () => {
  assert.equal(isSidebarModule("rongjing"), true);
  assert.equal(isSidebarModule("research"), true);
  assert.equal(isSidebarModule("knowledge"), false);
  assert.equal(isSidebarModule("history"), false);
  assert.equal(isSidebarModule("textTools"), false);
  assert.equal(isSidebarModule(null), false);
});
