import { useApp, useHostStyles, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";

/**
 * The sales chart, shown with get_sales_summary (src/orders.ts): revenue over
 * months as a line, or the top products or customers as bars. The buttons
 * regroup the same date range by calling get_sales_summary again through the
 * host, as the signed-in user. Drawn in plain SVG, with no chart library.
 *
 * Only the standard MCP Apps client (@modelcontextprotocol/ext-apps) is used,
 * nothing Claude-only or ChatGPT-only, so the same page works in both.
 */

// The shape of get_sales_summary's structuredContent (its outputSchema in src/orders.ts).
// Each group has a label column named after group_by (month, product or customer).
type GroupBy = "month" | "product" | "customer";
type Summary = {
  group_by: GroupBy;
  groups: Record<string, string | number>[];
  totals: { groups: number; orders: number; units: number; revenue: number };
};
type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };

/** The summary in a result, or the error to show instead. */
function readSummary(result: ToolResult): Summary | string {
  const text = (result.content ?? []).map((block) => block.text ?? "").join("\n").trim();
  if (result.isError) return text || "The sales couldn't be totalled.";
  const summary = result.structuredContent as Summary | undefined;
  if (!summary || !Array.isArray(summary.groups) || !summary.totals) return "The result came back in a shape this screen doesn't recognise. The answer in the chat is still right.";
  return summary;
}

const WIDTH = 600;

function SalesChart() {
  const [toolInput, setToolInput] = useState<Record<string, unknown>>();
  const [toolResult, setToolResult] = useState<ToolResult>();
  const [hostContext, setHostContext] = useState<McpUiHostContext>();
  const [summary, setSummary] = useState<Summary>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const latestRequest = useRef(0);

  // Connect to the host, with the handlers set before connecting.
  const { app, error: connectError } = useApp({
    appInfo: { name: "Stockroom sales chart", version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setToolInput(params.arguments);
      created.ontoolresult = (result) => setToolResult(result);
      created.onhostcontextchanged = (changed) => setHostContext((previous) => ({ ...previous, ...changed }));
    },
  });
  useEffect(() => setHostContext(app?.getHostContext()), [app]);
  useHostStyles(app, app?.getHostContext());
  useEffect(() => {
    document.documentElement.classList.toggle("dark", hostContext?.theme === "dark");
    const inset = hostContext?.safeAreaInsets;
    document.body.style.margin = inset ? `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px` : "";
  }, [hostContext]);

  const locale = hostContext?.locale;
  const money = (value: number) => value.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // Axis labels are short ("605K"): full amounts didn't fit beside the chart.
  const axis = (value: number) => value.toLocaleString(locale, { notation: "compact", maximumFractionDigits: 1 });

  useEffect(() => {
    if (!toolResult) return;
    // A new answer from the model wins over a regroup still on its way.
    latestRequest.current++;
    setLoading(false);
    const result = readSummary(toolResult);
    if (typeof result === "string") return setError(result);
    setError(undefined);
    setSummary(result);
  }, [toolResult]);

  async function regroup(groupBy: GroupBy) {
    if (!app || groupBy === summary?.group_by) return;
    // Two quick clicks send two calls, and the answers can come back in either
    // order. Only the latest click's answer is drawn (seen in claude.ai: the
    // customer bars briefly replaced the product bars that were asked for).
    const request = ++latestRequest.current;
    setLoading(true);
    setError(undefined);
    try {
      // The same date range and size as the model asked for, grouped another way.
      const keep = Object.fromEntries(["date_from", "date_to", "limit"].filter((key) => toolInput?.[key] !== undefined).map((key) => [key, toolInput?.[key]]));
      const result = readSummary(await app.callServerTool({ name: "get_sales_summary", arguments: { ...keep, group_by: groupBy } }));
      if (request !== latestRequest.current) return;
      if (typeof result === "string") return setError(result);
      setSummary(result);
    } catch {
      if (request === latestRequest.current) setError("Couldn't regroup the sales. Ask in the chat instead.");
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }

  if (connectError) return <p className="error">This screen couldn't connect to the chat. The sales are listed in the reply as text.</p>;
  if (!toolResult) return <p className="muted">Loading sales…</p>;
  if (!summary) return <p className="error">{error}</p>;

  // One point per group. Months are shown as "Mar 2026".
  const points = summary.groups.map((group) => {
    let label = String(group[summary.group_by] ?? "");
    if (summary.group_by === "month") {
      const [year, month] = label.split("-").map(Number);
      if (year && month) label = new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(locale, { month: "short", year: "numeric", timeZone: "UTC" });
    }
    return { label, revenue: Number(group.revenue ?? 0), orders: Number(group.orders ?? 0), units: Number(group.units ?? 0) };
  });
  const max = Math.max(...points.map((p) => p.revenue), 1);
  const title =
    summary.group_by === "month" ? "Revenue by month" : summary.group_by === "product" ? "Top products by revenue" : "Top customers by revenue";
  const ariaLabel = `${title}, chart. The same numbers are in the table below.`;

  // The chart: a line over months, or one bar per product or customer.
  let chart;
  if (points.length === 0) {
    chart = <p className="muted">No sales in this period.</p>;
  } else if (summary.group_by === "month") {
    const height = 220;
    // Room for the axis labels: the left one is short ("605K"), and the last
    // month's label is centred on the last point, so half of it sits past it.
    const left = 52, right = 36, top = 16, bottom = 28;
    const x = (i: number) => left + (points.length === 1 ? (WIDTH - left - right) / 2 : (i * (WIDTH - left - right)) / (points.length - 1));
    const y = (v: number) => top + (1 - v / max) * (height - top - bottom);
    const every = Math.ceil(points.length / 6); // label about six months, so the labels don't overlap
    chart = (
      <svg viewBox={`0 0 ${WIDTH} ${height}`} width="100%" role="img" aria-label={ariaLabel}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={left} x2={WIDTH - right} y1={y(max * f)} y2={y(max * f)} stroke="var(--border)" />
            <text x={left - 6} y={y(max * f) + 4} textAnchor="end" fontSize="11" fill="var(--text-muted)">{axis(max * f)}</text>
          </g>
        ))}
        <polyline points={points.map((p, i) => `${x(i)},${y(p.revenue)}`).join(" ")} fill="none" stroke="var(--accent)" strokeWidth="2" />
        {points.map((p, i) => (
          <g key={p.label}>
            <circle cx={x(i)} cy={y(p.revenue)} r="3.5" fill="var(--accent)">
              <title>{`${p.label}: ${money(p.revenue)}`}</title>
            </circle>
            {/* The last month always gets a label, so skip a regular one too close to it
                (ChatGPT showed "Nov 2026Dec 2026" run together). */}
            {(i === points.length - 1 || (i % every === 0 && points.length - 1 - i >= every)) && (
              <text x={x(i)} y={height - 8} textAnchor="middle" fontSize="11" fill="var(--text-muted)">{p.label}</text>
            )}
          </g>
        ))}
      </svg>
    );
  } else {
    const row = 26, labelWidth = 170, valueWidth = 90;
    chart = (
      <svg viewBox={`0 0 ${WIDTH} ${points.length * row + 4}`} width="100%" role="img" aria-label={ariaLabel}>
        {points.map((p, i) => {
          const width = Math.max((p.revenue / max) * (WIDTH - labelWidth - valueWidth), 2);
          const y = i * row + 4;
          return (
            <g key={p.label}>
              <text x={labelWidth - 8} y={y + 14} textAnchor="end" fontSize="12" fill="var(--text)">
                {p.label.length > 24 ? `${p.label.slice(0, 23)}…` : p.label}
              </text>
              <rect x={labelWidth} y={y} width={width} height={row - 8} rx="3" fill="var(--accent)">
                <title>{`${p.label}: ${money(p.revenue)}`}</title>
              </rect>
              <text x={labelWidth + width + 6} y={y + 14} fontSize="12" fill="var(--text-muted)">{money(p.revenue)}</text>
            </g>
          );
        })}
      </svg>
    );
  }

  const { totals } = summary;
  return (
    <div className="card">
      <div className="toolbar" role="group" aria-label="Group sales">
        {(["month", "product", "customer"] as const).map((groupBy) => (
          <button key={groupBy} type="button" aria-pressed={groupBy === summary.group_by} disabled={loading || !app} onClick={() => regroup(groupBy)}>
            By {groupBy}
          </button>
        ))}
        {loading && <span className="muted small">Loading…</span>}
      </div>
      <h2>{title}</h2>
      {chart}
      <p className="small muted" style={{ marginBottom: 0 }}>
        {points.length < totals.groups ? `Showing ${points.length} of ${totals.groups}. ` : ""}
        Totals over all: {totals.orders.toLocaleString(locale)} orders, {totals.units.toLocaleString(locale)} units, revenue {money(totals.revenue)}.
      </p>
      {error && <p className="error small">{error}</p>}
      {/* The chart's numbers for screen readers; hidden on screen. The class is
          on a div, not the table: a table ignores height: 1px and keeps its full
          height, which made the frame taller than the card and gave it a scrollbar. */}
      <div className="visually-hidden">
        <table>
          <caption>{title}</caption>
          <thead>
            <tr><th scope="col">Group</th><th scope="col">Orders</th><th scope="col">Units</th><th scope="col">Revenue</th></tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.label}><th scope="row">{p.label}</th><td>{p.orders}</td><td>{p.units}</td><td>{money(p.revenue)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// No <StrictMode>: in development it mounts components twice, which would connect to the host twice.
createRoot(document.getElementById("root")!).render(<SalesChart />);
