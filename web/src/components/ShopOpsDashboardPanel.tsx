import { useEffect, useMemo, useState } from "react";
import {
  xiaohongshuProductApi,
  type ShopDatacenterSummary,
  type ShopOpsDigestResponse,
  type ShopOrderSkuItem,
  type ShopOrderSummary,
  type ShopSearchWordItem,
} from "../lib/xiaohongshu-product-api.js";
import { getNativeBridge } from "../lib/native-bridge.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { WorkbenchModal } from "./WorkbenchModal.js";

type ShopWindow = "all" | "7d";
type WordSortKey = "shop" | "exposure_users" | "click_users" | "click_rate" | "pay_orders" | "pay_amount";
type SortDir = "desc" | "asc";

const money = (value: number) =>
  `¥${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const integer = (value: number) => value.toLocaleString("zh-CN");
const pct = (value: number) => `${value.toFixed(value >= 10 || value === 0 ? 1 : 2)}%`;

function parseCardNumber(raw: string): number | null {
  const cleaned = raw.replace(/[¥￥,%\s]/g, "");
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

const CARD_ORDER = [
  "支付金额",
  "支付订单数",
  "商品点击人数",
  "支付转化率",
  "商品卡",
  "退款金额(支付时间)",
  "退款率(支付时间)",
  "直播",
];

function Bar({ value, max }: { value: number; max: number }) {
  const width = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <span className="feedback-dashboard__track" aria-hidden="true">
      <span style={{ width: `${width}%` }} />
    </span>
  );
}

export function ShopOpsDashboardPanel({
  projectId,
  refreshToken = 0,
}: {
  projectId: string;
  refreshToken?: number;
}) {
  const [state, setState] = useState<ShopOpsDigestResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedShop, setSelectedShop] = useState("all");
  const [windowMode, setWindowMode] = useState<ShopWindow>("all");
  const [activeShopDetail, setActiveShopDetail] = useState<string>("all");
  const [dirModalOpen, setDirModalOpen] = useState(false);
  const [dirInput, setDirInput] = useState("");
  const [dirSaving, setDirSaving] = useState(false);
  const [dirError, setDirError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [wordSort, setWordSort] = useState<{ key: WordSortKey; dir: SortDir }>({ key: "pay_amount", dir: "desc" });

  function toggleWordSort(key: WordSortKey) {
    setWordSort(current =>
      current.key === key
        ? { key, dir: current.dir === "desc" ? "asc" : "desc" }
        : { key, dir: key === "shop" ? "asc" : "desc" },
    );
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(current => (state ? current : true));
    setError("");
    void xiaohongshuProductApi
      .shopDigest(projectId, controller.signal)
      .then(value => {
        if (!controller.signal.aborted) {
          setState(value);
          setLoading(false);
        }
      })
      .catch(reason => {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : "读取店铺数据失败，请重试。");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [projectId, refreshToken, reloadKey]);

  const digest = state?.digest ?? null;
  const ordersMap: Record<string, ShopOrderSummary> = digest?.orders ?? {};
  const dcMap: Record<string, ShopDatacenterSummary> = digest?.datacenter ?? {};

  const shopNames = useMemo(
    () => Array.from(new Set([...Object.keys(ordersMap), ...Object.keys(dcMap)])).sort(),
    [ordersMap, dcMap],
  );

  useEffect(() => {
    if (selectedShop !== "all" && !shopNames.includes(selectedShop)) {
      setSelectedShop("all");
    }
    if (activeShopDetail !== "all" && !shopNames.includes(activeShopDetail)) {
      setActiveShopDetail("all");
    }
  }, [shopNames, selectedShop, activeShopDetail]);

  const visibleShops = selectedShop === "all" ? shopNames : shopNames.filter(name => name === selectedShop);
  const effectiveDetailShop = selectedShop !== "all" ? selectedShop : activeShopDetail;
  const detailShops =
    effectiveDetailShop === "all" ? visibleShops : visibleShops.filter(name => name === effectiveDetailShop);

  const totals = useMemo(() => {
    let netOrders = 0;
    let netAmount = 0;
    let recent7dOrders = 0;
    let recent7dAmount = 0;
    let refundOrders = 0;
    let refundAmount = 0;
    let cardExposureUsers = 0;
    let cardClickUsers = 0;
    let cardPayAmount = 0;
    let cardPayUsers = 0;
    let hasProductCard = false;
    let searchPayAmount = 0;
    let searchPayOrders = 0;
    let searchClickUsers = 0;
    let hasSearchOverview = false;
    let minDate = "";
    let maxDate = "";

    for (const shop of visibleShops) {
      const od = ordersMap[shop];
      if (od) {
        netOrders += od.net_orders || 0;
        netAmount += od.net_amount || 0;
        recent7dOrders += od.recent_7d_net_orders || 0;
        recent7dAmount += od.recent_7d_net_amount || 0;
        refundOrders += od.refund_orders || 0;
        refundAmount += od.refund_amount || 0;
        const start = od.date_range?.[0] ?? "";
        const end = od.date_range?.[1] ?? "";
        if (start && (!minDate || start < minDate)) minDate = start;
        if (end && (!maxDate || end > maxDate)) maxDate = end;
      }
      const dc = dcMap[shop];
      if (dc?.product_card) {
        hasProductCard = true;
        cardExposureUsers += dc.product_card.exposure_users || 0;
        cardClickUsers += dc.product_card.click_users || 0;
        cardPayAmount += dc.product_card.pay_amount || 0;
        cardPayUsers += dc.product_card.pay_users || 0;
      }
      if (dc?.search_overview) {
        hasSearchOverview = true;
        searchPayAmount += dc.search_overview.pay_amount || 0;
        searchPayOrders += dc.search_overview.pay_orders || 0;
        searchClickUsers += dc.search_overview.click_users || 0;
      }
    }
    const displayOrders = windowMode === "7d" ? recent7dOrders : netOrders;
    const displayAmount = windowMode === "7d" ? recent7dAmount : netAmount;
    const avgOrder = displayOrders > 0 ? displayAmount / displayOrders : 0;
    const cardCtr = cardExposureUsers > 0 ? (cardClickUsers / cardExposureUsers) * 100 : 0;
    return {
      netOrders,
      netAmount,
      recent7dOrders,
      recent7dAmount,
      refundOrders,
      refundAmount,
      displayOrders,
      displayAmount,
      avgOrder,
      hasProductCard,
      cardExposureUsers,
      cardClickUsers,
      cardPayAmount,
      cardPayUsers,
      cardCtr,
      hasSearchOverview,
      searchPayAmount,
      searchPayOrders,
      searchClickUsers,
      dateRangeText: minDate && maxDate ? `${minDate} 至 ${maxDate}` : "",
    };
  }, [visibleShops, ordersMap, dcMap, windowMode]);

  const rankedShops = useMemo(() => {
    const items = visibleShops.map(shop => {
      const od = ordersMap[shop];
      const amount = windowMode === "7d" ? (od?.recent_7d_net_amount ?? 0) : (od?.net_amount ?? 0);
      const orders = windowMode === "7d" ? (od?.recent_7d_net_orders ?? 0) : (od?.net_orders ?? 0);
      return {
        shop,
        amount,
        orders,
        refundOrders: od?.refund_orders ?? 0,
      };
    });
    return items.sort((a, b) => b.amount - a.amount || b.orders - a.orders);
  }, [visibleShops, ordersMap, windowMode]);

  const maxShopAmount = Math.max(0, ...rankedShops.map(item => item.amount));

  const topSkus = useMemo(() => {
    const merged = new Map<string, ShopOrderSkuItem & { shop?: string }>();
    for (const shop of detailShops) {
      for (const sku of ordersMap[shop]?.top_skus ?? []) {
        const key = effectiveDetailShop === "all" ? `${shop}::${sku.label}` : sku.label;
        const prev = merged.get(key);
        if (prev) {
          prev.orders += sku.orders;
          prev.qty += sku.qty;
          prev.amount = Math.round((prev.amount + sku.amount) * 100) / 100;
        } else {
          merged.set(key, { ...sku, ...(effectiveDetailShop === "all" ? { shop } : {}) });
        }
      }
    }
    return [...merged.values()]
      .sort((a, b) => b.amount - a.amount || b.orders - a.orders)
      .slice(0, 8);
  }, [detailShops, effectiveDetailShop, ordersMap]);

  const aggregatedMetricCards = useMemo(() => {
    const groups = new Map<
      string,
      { sum: number; count: number; isMoney: boolean; isRate: boolean; rawSingle: string }
    >();
    for (const shop of detailShops) {
      for (const [label, rawValue] of dcMap[shop]?.cards ?? []) {
        if (!label || !rawValue || rawValue === "占比") continue;
        const num = parseCardNumber(rawValue);
        if (num === null) continue;
        const isMoney = rawValue.includes("¥") || rawValue.includes("￥") || label.includes("金额");
        const isRate = rawValue.includes("%") || label.includes("率");
        const entry = groups.get(label);
        if (entry) {
          entry.sum += num;
          entry.count += 1;
          entry.isMoney = entry.isMoney || isMoney;
          entry.isRate = entry.isRate || isRate;
        } else {
          groups.set(label, { sum: num, count: 1, isMoney, isRate, rawSingle: rawValue });
        }
      }
    }
    return [...groups.entries()]
      .filter(([label, item]) => !(label === "直播" && item.sum === 0))
      .sort(([a], [b]) => {
        const ia = CARD_ORDER.indexOf(a);
        const ib = CARD_ORDER.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      })
      .map(([label, item]) => {
        const display =
          item.count === 1 && !item.isMoney && !item.isRate
            ? item.rawSingle
            : item.isRate
              ? pct(item.sum / item.count)
              : item.isMoney
                ? money(item.sum)
                : integer(Math.round(item.sum));
        const sub =
          item.count === 1
            ? detailShops.length === 1
              ? detailShops[0]
              : "1 家店有数"
            : item.isRate
              ? `${item.count} 家店均值`
              : `${item.count} 家店合计`;
        return { label, display, sub };
      });
  }, [detailShops, dcMap]);

  const productCardRows = useMemo(
    () =>
      detailShops
        .filter(shop => dcMap[shop]?.product_card)
        .map(shop => ({ shop, report: dcMap[shop]!.product_card! })),
    [detailShops, dcMap],
  );

  const searchOverviewRows = useMemo(
    () =>
      detailShops
        .filter(shop => dcMap[shop]?.search_overview)
        .map(shop => ({ shop, report: dcMap[shop]!.search_overview! })),
    [detailShops, dcMap],
  );

  const searchWords = useMemo(() => {
    const items: Array<ShopSearchWordItem & { shop: string }> = [];
    for (const shop of detailShops) {
      for (const item of dcMap[shop]?.search_words ?? []) {
        items.push({ ...item, shop });
      }
    }
    const factor = wordSort.dir === "desc" ? -1 : 1;
    return items.sort((a, b) => {
      if (wordSort.key === "shop") {
        const cmp = a.shop.localeCompare(b.shop, "zh-CN");
        return cmp !== 0 ? cmp * factor : b.pay_amount - a.pay_amount;
      }
      const diff = (a[wordSort.key] ?? 0) - (b[wordSort.key] ?? 0);
      if (diff !== 0) return diff * factor;
      return b.pay_amount - a.pay_amount || b.click_users - a.click_users;
    });
  }, [detailShops, dcMap, wordSort]);

  function openDirModal() {
    setDirInput(state?.configuredDataDir ?? state?.dataDir ?? "");
    setDirError("");
    setDirModalOpen(true);
  }

  async function pickFolder() {
    const bridge = getNativeBridge();
    if (!bridge?.selectDirectory) return;
    const picked = await bridge.selectDirectory("选择店铺数据目录", dirInput || state?.dataDir || undefined);
    if (picked) {
      setDirInput(picked);
      setDirError("");
    }
  }

  async function saveDir(nextDir: string | null) {
    setDirSaving(true);
    setDirError("");
    try {
      const updated = await xiaohongshuProductApi.saveShopDataDir(projectId, nextDir);
      setState(updated);
      setDirModalOpen(false);
    } catch (reason) {
      setDirError(reason instanceof Error ? reason.message : "保存目录失败，请检查路径。");
    } finally {
      setDirSaving(false);
    }
  }

  const hasNativePicker = Boolean(getNativeBridge()?.selectDirectory);

  return (
    <section className="ops-feedback shop-ops-panel" aria-label="店铺数据">
      {error && <p role="alert" className="research-error">{error}</p>}
      {loading && !state && <p role="status">正在读取店铺数据…</p>}
      {state && (
        <section className="ops-feedback__analytics" aria-label="店铺经营看板">
          <div className="ops-feedback__filters shop-ops__filters">
            <WorkbenchSelect
              label="筛选店铺"
              value={selectedShop}
              disabled={!shopNames.length}
              options={[
                { value: "all", label: shopNames.length ? `全部店铺（${shopNames.length} 家）` : "全部店铺" },
                ...shopNames.map(name => ({ value: name, label: name })),
              ]}
              onChange={value => {
                setSelectedShop(value);
                setActiveShopDetail(value);
              }}
            />
            <WorkbenchSelect
              label="店铺统计口径"
              value={windowMode}
              disabled={!shopNames.length}
              options={[
                { value: "all", label: "在表全量订单（近 30 天）" },
                { value: "7d", label: "近 7 日核心表现" },
              ]}
              onChange={value => setWindowMode(value as ShopWindow)}
            />
            <div className="shop-ops__dir-buttons">
              <button type="button" className="ghost-button" onClick={openDirModal}>
                {state.configuredDataDir ? "切换数据目录" : "关联已有目录"}
              </button>
              <button
                type="button"
                className="ghost-button"
                onClick={() => setReloadKey(value => value + 1)}
                title="重新读取本地摘要文件"
              >
                刷新
              </button>
            </div>
          </div>

          {state.digestError && <p role="alert" className="research-error">{state.digestError}</p>}

          {!digest || !shopNames.length ? (
            <div className="feedback-dashboard__empty shop-ops__empty">
              <p>当前目录尚无已聚合的店铺数据摘要。</p>
              <p>请使用 xiaohongshu-shop-ops Skill 拉取千帆订单与数据中心并生成摘要，或点击上方「关联已有目录」选择已有导出目录。</p>
              <small>读取目录：{state.dataDir}</small>
            </div>
          ) : (
            <div className="feedback-dashboard" aria-label="店铺经营概况">
              <section className="feedback-dashboard__platform">
                <div className="feedback-dashboard__cards">
                  <div className="feedback-dashboard__stat">
                    <strong className="feedback-dashboard__value">{money(totals.displayAmount)}</strong>
                    <div className="feedback-dashboard__stat-meta">
                      <span>{windowMode === "7d" ? "近 7 日净成交" : "净成交金额"}</span>
                      <small>{integer(totals.displayOrders)} 单</small>
                    </div>
                  </div>
                  <div className="feedback-dashboard__stat">
                    <strong className="feedback-dashboard__value">{money(windowMode === "7d" ? totals.netAmount : totals.recent7dAmount)}</strong>
                    <div className="feedback-dashboard__stat-meta">
                      <span>{windowMode === "7d" ? "在表总净成交" : "近 7 日净成交"}</span>
                      <small>{integer(windowMode === "7d" ? totals.netOrders : totals.recent7dOrders)} 单</small>
                    </div>
                  </div>
                  <div className="feedback-dashboard__stat">
                    <strong className="feedback-dashboard__value">{integer(totals.refundOrders)}</strong>
                    <div className="feedback-dashboard__stat-meta">
                      <span>退款单数</span>
                      <small>{money(totals.refundAmount)}</small>
                    </div>
                  </div>
                  {totals.hasProductCard && (
                    <div className="feedback-dashboard__stat">
                      <strong className="feedback-dashboard__value">{money(totals.cardPayAmount)}</strong>
                      <div className="feedback-dashboard__stat-meta">
                        <span>商品卡成交</span>
                        <small>{pct(totals.cardCtr)}</small>
                      </div>
                    </div>
                  )}
                  {totals.hasSearchOverview && (
                    <div className="feedback-dashboard__stat">
                      <strong className="feedback-dashboard__value">{money(totals.searchPayAmount)}</strong>
                      <div className="feedback-dashboard__stat-meta">
                        <span>搜索成交</span>
                        <small>{integer(totals.searchPayOrders)} 单</small>
                      </div>
                    </div>
                  )}
                  {(() => {
                    const missing = 2 - (totals.hasProductCard ? 1 : 0) - (totals.hasSearchOverview ? 1 : 0);
                    if (missing <= 0) return null;
                    const preferred = ["商品点击人数", "支付转化率", "支付金额", "支付订单数", "退款率(支付时间)"];
                    const extras = preferred
                      .map(name => aggregatedMetricCards.find(item => item.label === name))
                      .filter((item): item is (typeof aggregatedMetricCards)[number] => Boolean(item))
                      .slice(0, missing);
                    return extras.map(item => (
                      <div key={`kpi-${item.label}`} className="feedback-dashboard__stat">
                        <strong className="feedback-dashboard__value">{item.display}</strong>
                        <div className="feedback-dashboard__stat-meta">
                          <span>{item.label}</span>
                          <small>{item.sub}</small>
                        </div>
                      </div>
                    ));
                  })()}
                </div>

                <div className="feedback-dashboard__charts">
                  {productCardRows.length > 0 && (
                    <section className="feedback-dashboard__chart feedback-dashboard__chart--equal shop-ops__report-card" aria-label="商品卡报表">
                      <div className="feedback-dashboard__heading">
                        <h4>商品卡报表</h4>
                        <span className="feedback-dashboard__chip">曝光、点击与支付转化</span>
                      </div>
                      <div className="research-table-scroll ops-feedback__bounded-table">
                        <table className="shop-ops__compact-table" aria-label="商品卡指标表">
                          <thead>
                            <tr>
                              <th>店铺</th>
                              <th className="is-num">曝光人数</th>
                              <th className="is-num">点击人数</th>
                              <th className="is-num">点击率</th>
                              <th className="is-num">点击支付率</th>
                              <th className="is-num">支付金额</th>
                            </tr>
                          </thead>
                          <tbody>
                            {productCardRows.map(({ shop, report }) => (
                              <tr key={shop}>
                                <td>
                                  <span className="shop-ops__shop-cell">{shop}</span>
                                  {report.period && <small>{report.period}</small>}
                                </td>
                                <td className="is-num">{integer(report.exposure_users)}</td>
                                <td className="is-num">{integer(report.click_users)}</td>
                                <td className="is-num">{pct(report.ctr)}</td>
                                <td className="is-num">{pct(report.pay_rate)}</td>
                                <td className="is-num">
                                  <strong>{money(report.pay_amount)}</strong>
                                  <small>{integer(report.pay_users)} 人</small>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  {searchOverviewRows.length > 0 && (
                    <section className="feedback-dashboard__chart feedback-dashboard__chart--equal shop-ops__report-card" aria-label="搜索总览">
                      <div className="feedback-dashboard__heading">
                        <h4>搜索总览</h4>
                        <span className="feedback-dashboard__chip">搜索成交占比与转化</span>
                      </div>
                      <div className="research-table-scroll ops-feedback__bounded-table">
                        <table className="shop-ops__compact-table" aria-label="搜索总览指标表">
                          <thead>
                            <tr>
                              <th>店铺</th>
                              <th className="is-num">搜索支付</th>
                              <th className="is-num">支付占比</th>
                              <th className="is-num">点击人数</th>
                              <th className="is-num">点击率</th>
                              <th className="is-num">支付转化</th>
                            </tr>
                          </thead>
                          <tbody>
                            {searchOverviewRows.map(({ shop, report }) => (
                              <tr key={shop}>
                                <td><span className="shop-ops__shop-cell">{shop}</span></td>
                                <td className="is-num">
                                  <strong>{money(report.pay_amount)}</strong>
                                  <small>{integer(report.pay_orders)} 单</small>
                                </td>
                                <td className="is-num">{pct(report.pay_amount_share)}</td>
                                <td className="is-num">{integer(report.click_users)}</td>
                                <td className="is-num">{pct(report.click_rate)}</td>
                                <td className="is-num">{pct(report.pay_rate)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  <section className="feedback-dashboard__chart feedback-dashboard__wide feedback-master-detail shop-ops__master-detail" aria-label="店铺成交与商品规格">
                    <div className="feedback-master-detail__side">
                      <div className="feedback-master-detail__head">
                        <div className="feedback-master-detail__title">
                          <h4>店铺成交排行</h4>
                          <span className="feedback-master-detail__sub">
                            {windowMode === "7d" ? "近 7 日净成交" : "全量净成交"}
                            {totals.dateRangeText ? ` · ${totals.dateRangeText}` : ""}
                          </span>
                        </div>
                        {selectedShop === "all" && effectiveDetailShop !== "all" && (
                          <button
                            type="button"
                            className="ghost-button shop-ops__reset-detail"
                            onClick={() => setActiveShopDetail("all")}
                          >
                            全部店铺
                          </button>
                        )}
                      </div>
                      <div className="feedback-topics__list feedback-master-detail__list">
                        <ol className="feedback-dashboard__bars">
                          {rankedShops.map((item, idx) => {
                            const active = effectiveDetailShop === item.shop;
                            return (
                              <li key={item.shop} className={active ? "is-active" : undefined}>
                                <button
                                  type="button"
                                  aria-pressed={active}
                                  onClick={() => {
                                    if (selectedShop === "all") {
                                      setActiveShopDetail(current => (current === item.shop ? "all" : item.shop));
                                    }
                                  }}
                                >
                                  <span className="feedback-master-detail__row-title">
                                    <span className="feedback-master-detail__index">{String(idx + 1).padStart(2, "0")}</span>
                                    <span className="feedback-master-detail__name">{item.shop}</span>
                                  </span>
                                  <small>
                                    {integer(item.orders)} 单
                                    {item.refundOrders > 0 ? ` · 退 ${item.refundOrders} 单` : ""}
                                  </small>
                                </button>
                                <strong>{money(item.amount)}</strong>
                                <Bar value={item.amount} max={maxShopAmount} />
                              </li>
                            );
                          })}
                        </ol>
                      </div>
                    </div>

                    <div className="feedback-master-detail__main shop-ops__sku-pane">
                      <div className="feedback-master-detail__head">
                        <div className="feedback-master-detail__title">
                          <h4>
                            {effectiveDetailShop === "all"
                              ? "全部店铺 · Top 成交商品规格"
                              : `${effectiveDetailShop} · Top 成交商品规格`}
                          </h4>
                          <span className="feedback-master-detail__sub">
                            {windowMode === "7d" ? "近 7 日净成交排行" : "全量净成交排行"} · Top {Math.min(topSkus.length, 5)}
                          </span>
                        </div>
                      </div>
                      {topSkus.length ? (
                        <ul className="feedback-topics__works feedback-topics__works--lined shop-ops__sku-list">
                          {topSkus.slice(0, 5).map((sku, idx) => (
                            <li key={`${sku.shop ?? ""}:${sku.label}:${idx}`}>
                              <span className={`feedback-topics__rank${idx < 3 ? " is-top" : ""}`}>{idx + 1}</span>
                              <div className="feedback-topics__work-body">
                                <span className="shop-ops__sku-name" title={sku.label}>{sku.label}</span>
                                <small>
                                  {sku.shop ? `${sku.shop} · ` : ""}
                                  {integer(sku.orders)} 单 · {integer(sku.qty)} 件
                                </small>
                              </div>
                              <div className="feedback-topics__work-metric">
                                <strong>{money(sku.amount)}</strong>
                                <span>成交额</span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="research-muted">当前范围暂无成交规格明细。</p>
                      )}
                    </div>
                  </section>

                  {aggregatedMetricCards.length > 0 && (
                    <section className="feedback-dashboard__chart feedback-dashboard__wide shop-ops__summary-strip" aria-label="千帆经营卡片">
                      <div className="feedback-dashboard__heading">
                        <h4>{effectiveDetailShop === "all" ? "经营指标汇总" : `${effectiveDetailShop} · 经营指标`}</h4>
                        <span className="feedback-dashboard__chip">千帆数据中心核心指标 · 近 7 天</span>
                      </div>
                      <div className="shop-ops__metric-strip">
                        {aggregatedMetricCards.map(item => (
                          <div key={item.label} className="shop-ops__metric-tile">
                            <strong>{item.display}</strong>
                            <div className="shop-ops__metric-meta">
                              <span>{item.label}</span>
                              <small>{item.sub}</small>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {searchWords.length > 0 && (
                    <section className="feedback-dashboard__chart feedback-dashboard__wide" aria-label="搜索词明细">
                      <div className="feedback-dashboard__heading">
                        <h4>搜索词明细</h4>
                        <span>点击表头可升降序排序 · 共 {searchWords.length} 个词</span>
                      </div>
                      <div className="research-table-scroll ops-feedback__bounded-table">
                        <table aria-label="搜索词明细表">
                          <thead>
                            <tr>
                              <th>搜索词</th>
                              {(
                                [
                                  ["shop", "店铺"],
                                  ["exposure_users", "商卡曝光"],
                                  ["click_users", "点击人数"],
                                  ["click_rate", "点击率"],
                                  ["pay_orders", "支付单数"],
                                  ["pay_amount", "支付金额"],
                                ] as Array<[WordSortKey, string]>
                              ).map(([key, title]) => {
                                const active = wordSort.key === key;
                                const arrow = active ? (wordSort.dir === "desc" ? "↓" : "↑") : "↕";
                                return (
                                  <th
                                    key={key}
                                    aria-sort={active ? (wordSort.dir === "desc" ? "descending" : "ascending") : "none"}
                                  >
                                    <button
                                      type="button"
                                      className={`shop-ops__sort-btn${active ? " is-active" : ""}`}
                                      onClick={() => toggleWordSort(key)}
                                    >
                                      {title}
                                      <span aria-hidden="true">{arrow}</span>
                                    </button>
                                  </th>
                                );
                              })}
                            </tr>
                          </thead>
                          <tbody>
                            {searchWords.map((item, idx) => (
                              <tr key={`${item.shop}:${item.word}:${idx}`}>
                                <td>{item.word}</td>
                                <td>{item.shop}</td>
                                <td>{integer(item.exposure_users)}</td>
                                <td>{integer(item.click_users)}</td>
                                <td>{pct(item.click_rate)}</td>
                                <td>{integer(item.pay_orders)}</td>
                                <td><strong>{money(item.pay_amount)}</strong></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}
                </div>
              </section>
            </div>
          )}
        </section>
      )}

      {dirModalOpen && (
        <WorkbenchModal label="设置店铺数据目录" compact onClose={() => setDirModalOpen(false)}>
          <p className="research-muted">
            指定保存千帆订单与数据中心导出件的本地文件夹（目录内需包含或将生成 <code>digest/latest.json</code>）。
          </p>
          <div className="ops-feedback__form">
            <label>
              本地文件夹路径
              <input
                aria-label="店铺数据文件夹路径"
                value={dirInput}
                disabled={dirSaving}
                placeholder={state?.defaultDataDir || "输入或选择本地文件夹"}
                onChange={event => setDirInput(event.target.value)}
              />
            </label>
            {hasNativePicker && (
              <button type="button" className="ghost-button" disabled={dirSaving} onClick={() => void pickFolder()}>
                选择文件夹…
              </button>
            )}
          </div>
          {dirError && <p role="alert" className="research-error">{dirError}</p>}
          <div className="ops-feedback__dialog-actions shop-ops__modal-actions">
            {state?.configuredDataDir && (
              <button type="button" className="ghost-button" disabled={dirSaving} onClick={() => void saveDir(null)}>
                恢复默认目录
              </button>
            )}
            <button type="button" className="ghost-button" disabled={dirSaving} onClick={() => setDirModalOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={dirSaving || !dirInput.trim()}
              onClick={() => void saveDir(dirInput.trim())}
            >
              {dirSaving ? "正在保存…" : "保存并刷新"}
            </button>
          </div>
        </WorkbenchModal>
      )}
    </section>
  );
}
