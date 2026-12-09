import { useEffect, useMemo, useState } from "react";
import {
  xiaohongshuProductApi,
  type ShopDatacenterSummary,
  type ShopNoteMetricItem,
  type ShopOpsDigestResponse,
  type ShopOrderSkuItem,
  type ShopOrderSummary,
} from "../lib/xiaohongshu-product-api.js";
import { getNativeBridge } from "../lib/native-bridge.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { WorkbenchModal } from "./WorkbenchModal.js";

type ShopWindow = "all" | "7d";

const money = (value: number) =>
  `¥${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const integer = (value: number) => value.toLocaleString("zh-CN");

function Bar({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <span className="feedback-dashboard__track" aria-hidden="true">
      <span style={{ width: `${pct}%` }} />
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

  const totals = useMemo(() => {
    let netOrders = 0;
    let netAmount = 0;
    let recent7dOrders = 0;
    let recent7dAmount = 0;
    let refundOrders = 0;
    let refundAmount = 0;
    let noteReads = 0;
    let noteClicks = 0;
    let notePayOrders = 0;
    let notePayAmount = 0;
    let hasDatacenter = false;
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
      if (dc) {
        hasDatacenter = true;
        noteReads += dc.note_reads || 0;
        noteClicks += dc.note_clicks || 0;
        notePayOrders += dc.note_pay_orders || 0;
        notePayAmount += dc.note_pay_amount || 0;
      }
    }
    const displayOrders = windowMode === "7d" ? recent7dOrders : netOrders;
    const displayAmount = windowMode === "7d" ? recent7dAmount : netAmount;
    const avgOrder = displayOrders > 0 ? displayAmount / displayOrders : 0;
    const clickRate = noteReads > 0 ? (noteClicks / noteReads) * 100 : 0;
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
      noteReads,
      noteClicks,
      notePayOrders,
      notePayAmount,
      clickRate,
      hasDatacenter,
      dateRangeText: minDate && maxDate ? `${minDate} 至 ${maxDate}` : "",
    };
  }, [visibleShops, ordersMap, dcMap, windowMode]);

  const rankedShops = useMemo(() => {
    const items = visibleShops.map(shop => {
      const od = ordersMap[shop];
      const dc = dcMap[shop];
      const amount = windowMode === "7d" ? (od?.recent_7d_net_amount ?? 0) : (od?.net_amount ?? 0);
      const orders = windowMode === "7d" ? (od?.recent_7d_net_orders ?? 0) : (od?.net_orders ?? 0);
      return {
        shop,
        amount,
        orders,
        refundOrders: od?.refund_orders ?? 0,
        noteClicks: dc?.note_clicks ?? 0,
      };
    });
    return items.sort((a, b) => b.amount - a.amount || b.orders - a.orders);
  }, [visibleShops, ordersMap, dcMap, windowMode]);

  const maxShopAmount = Math.max(0, ...rankedShops.map(item => item.amount));

  const topSkus = useMemo(() => {
    const targetShops =
      effectiveDetailShop === "all" ? visibleShops : visibleShops.filter(name => name === effectiveDetailShop);
    const merged = new Map<string, ShopOrderSkuItem & { shop?: string }>();
    for (const shop of targetShops) {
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
  }, [effectiveDetailShop, visibleShops, ordersMap]);

  const { topDealNotes, zeroDealNotes } = useMemo(() => {
    const targetShops =
      effectiveDetailShop === "all" ? visibleShops : visibleShops.filter(name => name === effectiveDetailShop);
    const deals: Array<ShopNoteMetricItem & { shop: string }> = [];
    const potentials: Array<ShopNoteMetricItem & { shop: string }> = [];
    for (const shop of targetShops) {
      const dc = dcMap[shop];
      if (!dc) continue;
      for (const item of dc.top_deal_notes ?? []) deals.push({ ...item, shop });
      for (const item of dc.potential_zero_deal_notes ?? []) potentials.push({ ...item, shop });
    }
    deals.sort((a, b) => b.pay_amount - a.pay_amount || b.pay_orders - a.pay_orders || b.clicks - a.clicks);
    potentials.sort((a, b) => b.clicks - a.clicks || b.reads - a.reads || (b.likes + b.collects) - (a.likes + a.collects));
    return { topDealNotes: deals.slice(0, 6), zeroDealNotes: potentials.slice(0, 6) };
  }, [effectiveDetailShop, visibleShops, dcMap]);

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
            <label>
              店铺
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
            </label>
            <label>
              统计口径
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
            </label>
            <div className="shop-ops__dir-action">
              <span>数据目录</span>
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
          </div>

          {state.digestError && <p role="alert" className="research-error">{state.digestError}</p>}

          {!digest || !shopNames.length ? (
            <div className="feedback-dashboard__empty shop-ops__empty">
              <p>当前目录尚无已聚合的店铺数据摘要。</p>
              <p>可以直接在下方对话框让 AI 拉取千帆订单与数据中心（拉取后自动聚合刷新），或点击上方「关联已有目录」选择电脑里已保存千帆导出数据的文件夹。</p>
              <small>当前读取目录：{state.dataDir}</small>
            </div>
          ) : (
            <div className="feedback-dashboard" aria-label="店铺经营概况">
              <section className="feedback-dashboard__platform">
                <div className="feedback-dashboard__heading">
                  <h3>{selectedShop === "all" ? `全部店铺 · 经营概况` : `${selectedShop} · 经营概况`}</h3>
                  <span>
                    {totals.dateRangeText ? `订单范围 ${totals.dateRangeText}` : "已聚合记录"}
                    {digest.generated_at ? ` · 聚合于 ${digest.generated_at}` : ""}
                  </span>
                </div>
                <div className="feedback-dashboard__cards">
                  <div className="feedback-dashboard__stat">
                    <span>{windowMode === "7d" ? "近 7 日净成交" : "净成交金额"}</span>
                    <strong>{money(totals.displayAmount)}</strong>
                    <small>{integer(totals.displayOrders)} 单 · 均单 {money(totals.avgOrder)}</small>
                  </div>
                  <div className="feedback-dashboard__stat">
                    <span>{windowMode === "7d" ? "在表总净成交" : "近 7 日净成交"}</span>
                    <strong>{money(windowMode === "7d" ? totals.netAmount : totals.recent7dAmount)}</strong>
                    <small>{integer(windowMode === "7d" ? totals.netOrders : totals.recent7dOrders)} 单</small>
                  </div>
                  <div className="feedback-dashboard__stat">
                    <span>退款单数</span>
                    <strong>{integer(totals.refundOrders)}</strong>
                    <small>退款金额 {money(totals.refundAmount)}</small>
                  </div>
                  {totals.hasDatacenter && (
                    <>
                      <div className="feedback-dashboard__stat">
                        <span>笔记阅读 / 点击</span>
                        <strong>{integer(totals.noteClicks)}</strong>
                        <small>阅读 {integer(totals.noteReads)} · 点击率 {totals.clickRate.toFixed(1)}%</small>
                      </div>
                      <div className="feedback-dashboard__stat">
                        <span>笔记归因成交</span>
                        <strong>{money(totals.notePayAmount)}</strong>
                        <small>{integer(totals.notePayOrders)} 单（千帆数据中心）</small>
                      </div>
                    </>
                  )}
                </div>

                <div className="feedback-dashboard__charts">
                  <section className="feedback-dashboard__chart feedback-dashboard__topics" aria-label="店铺成交与商品规格">
                    <div className="feedback-dashboard__heading">
                      <h4>店铺成交排行与 Top 规格</h4>
                      <span>{windowMode === "7d" ? "按近 7 日净成交排序" : "按在表净成交排序"}</span>
                    </div>
                    <div className="feedback-topics__layout">
                      <div className="feedback-topics__list">
                        <ol className="feedback-dashboard__bars">
                          {rankedShops.map(item => {
                            const active = effectiveDetailShop === item.shop;
                            return (
                              <li key={item.shop}>
                                <button
                                  type="button"
                                  aria-pressed={active}
                                  onClick={() => {
                                    if (selectedShop === "all") {
                                      setActiveShopDetail(current => (current === item.shop ? "all" : item.shop));
                                    }
                                  }}
                                >
                                  {item.shop}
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
                      <div className="shop-ops__sku-pane">
                        <div className="feedback-dashboard__heading">
                          <h4>
                            {effectiveDetailShop === "all"
                              ? "全部店铺 · Top 成交商品规格"
                              : `${effectiveDetailShop} · Top 成交商品规格`}
                          </h4>
                          {selectedShop === "all" && effectiveDetailShop !== "all" && (
                            <button
                              type="button"
                              className="ghost-button shop-ops__reset-detail"
                              onClick={() => setActiveShopDetail("all")}
                            >
                              查看全部店铺
                            </button>
                          )}
                        </div>
                        {topSkus.length ? (
                          <ul className="feedback-topics__works">
                            {topSkus.map((sku, idx) => (
                              <li key={`${sku.shop ?? ""}:${sku.label}:${idx}`}>
                                <span>{sku.label}</span>
                                <strong>{money(sku.amount)}</strong>
                                <small>
                                  {sku.shop ? `${sku.shop} · ` : ""}
                                  {integer(sku.orders)} 单 · {integer(sku.qty)} 件
                                </small>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="research-muted">当前范围暂无成交规格明细。</p>
                        )}
                      </div>
                    </div>
                  </section>

                  {totals.hasDatacenter && (
                    <>
                      <section className="feedback-dashboard__chart" aria-label="高成交笔记">
                        <div className="feedback-dashboard__heading">
                          <h4>高成交笔记</h4>
                          <span>按笔记归因支付金额排序</span>
                        </div>
                        {topDealNotes.length ? (
                          <ul className="feedback-topics__works">
                            {topDealNotes.map((note, idx) => (
                              <li key={`${note.shop}:${note.title}:${idx}`}>
                                <span>{note.title || "未命名笔记"}</span>
                                <strong>{money(note.pay_amount)}</strong>
                                <small>
                                  {note.shop}
                                  {note.author ? ` · ${note.author}` : ""} · {integer(note.pay_orders)} 单 · 点击{" "}
                                  {integer(note.clicks)} · 阅读 {integer(note.reads)}
                                </small>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="research-muted">当前范围尚无产生归因成交的笔记记录。</p>
                        )}
                      </section>

                      <section className="feedback-dashboard__chart" aria-label="高流量零成交潜力笔记">
                        <div className="feedback-dashboard__heading">
                          <h4>高流量 0 成交潜力笔记</h4>
                          <span>高点击 / 高阅读但未转化，优先检查商品卡</span>
                        </div>
                        {zeroDealNotes.length ? (
                          <ul className="feedback-topics__works">
                            {zeroDealNotes.map((note, idx) => (
                              <li key={`${note.shop}:${note.title}:${idx}`}>
                                <span>{note.title || "未命名笔记"}</span>
                                <strong>{integer(note.clicks)} 点击</strong>
                                <small>
                                  {note.shop}
                                  {note.author ? ` · ${note.author}` : ""} · 阅读 {integer(note.reads)} · 赞{" "}
                                  {integer(note.likes)} / 藏 {integer(note.collects)}
                                </small>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="research-muted">当前范围暂无高流量 0 成交笔记。</p>
                        )}
                      </section>
                    </>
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
