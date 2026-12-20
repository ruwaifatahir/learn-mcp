import { useApp, useHostStyles, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";

/**
 * The orders table, shown with list_orders (src/orders.ts). It starts with the
 * page the model asked for, and "Load more" fetches the next page by calling
 * list_orders through the host: as the signed-in user, so the server scopes
 * it to their company again. The widget never gets data any other way.
 *
 * Only the standard MCP Apps client (@modelcontextprotocol/ext-apps) is used,
 * nothing Claude-only or ChatGPT-only, so the same page works in both.
 */

// The shape of list_orders' structuredContent (its outputSchema in src/orders.ts).
type Order = { order_number: string; order_date: string; customer: string; city: string; lines: number; units: number; total: number };
type Page = { orders: Order[]; matching_orders: number; next_cursor?: string };
type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };

// The filters list_orders takes. Load more must send exactly the same ones
// with the cursor, or the next page would belong to a different list.
const FILTERS = ["date_from", "date_to", "customer", "product", "limit"];

/** The page in a result, or the error to show instead. */
function readPage(result: ToolResult): Page | string {
  const text = (result.content ?? []).map((block) => block.text ?? "").join("\n").trim();
  if (result.isError) return text || "The orders couldn't be read.";
  const page = result.structuredContent as Page | undefined;
  if (!page || !Array.isArray(page.orders)) return "The result came back in a shape this screen doesn't recognise. The answer in the chat is still right.";
  return page;
}

function OrdersTable() {
  const [toolInput, setToolInput] = useState<Record<string, unknown>>();
  const [toolResult, setToolResult] = useState<ToolResult>();
  const [hostContext, setHostContext] = useState<McpUiHostContext>();
  const [orders, setOrders] = useState<Order[]>([]);
  const [matching, setMatching] = useState(0);
  const [cursor, setCursor] = useState<string>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  // Connect to the host. The handlers are set before connecting, so the
  // first input and result can't arrive before anyone is listening.
  const { app, error: connectError } = useApp({
    appInfo: { name: "Stockroom orders table", version: "0.1.0" },
    capabilities: {},
    autoResize: true, // the iframe's height follows the table
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setToolInput(params.arguments);
      created.ontoolresult = (result) => setToolResult(result);
      created.onhostcontextchanged = (changed) => setHostContext((previous) => ({ ...previous, ...changed }));
    },
  });
  useEffect(() => setHostContext(app?.getHostContext()), [app]);
  // The host's colours and fonts, where it sends them (theme.css has fallbacks).
  useHostStyles(app, app?.getHostContext());
  // Light or dark, and room for the host's own overlays.
  useEffect(() => {
    document.documentElement.classList.toggle("dark", hostContext?.theme === "dark");
    const inset = hostContext?.safeAreaInsets;
    document.body.style.margin = inset ? `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px` : "";
  }, [hostContext]);

  const locale = hostContext?.locale;
  const money = (value: number) => value.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const date = (value: string) => new Date(`${value}T00:00:00Z`).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

  // The first page, from the model's own call.
  useEffect(() => {
    if (!toolResult) return;
    const page = readPage(toolResult);
    if (typeof page === "string") return setError(page);
    setError(undefined);
    setOrders(page.orders);
    setMatching(page.matching_orders);
    setCursor(page.next_cursor);
  }, [toolResult]);

  async function loadMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setError(undefined);
    try {
      const filters = Object.fromEntries(FILTERS.filter((key) => toolInput?.[key] !== undefined).map((key) => [key, toolInput?.[key]]));
      const page = readPage(await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor } }));
      if (typeof page === "string") return setError(page);
      setOrders((previous) => [...previous, ...page.orders]);
      setMatching(page.matching_orders);
      setCursor(page.next_cursor);
    } catch {
      setError("The next page couldn't be loaded. Ask in the chat for more orders instead.");
    } finally {
      setLoading(false);
    }
  }

  if (connectError) return <p className="error">This screen couldn't connect to the chat. The orders are listed in the reply as text.</p>;
  if (!toolResult) return <p className="muted">Loading orders…</p>;
  if (error && orders.length === 0) return <p className="error">{error}</p>;
  if (orders.length === 0) return <p className="muted">No orders match these filters.</p>;

  return (
    <div className="card">
      <div className="scroll-x">
        <table>
          <caption>
            Showing {orders.length.toLocaleString(locale)} of {matching.toLocaleString(locale)} matching orders, newest first
          </caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col">City</th>
              <th scope="col" className="num">Lines</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.order_number}>
                <th scope="row">{order.order_number}</th>
                <td>{date(order.order_date)}</td>
                <td>{order.customer}</td>
                <td>{order.city}</td>
                <td className="num">{order.lines.toLocaleString(locale)}</td>
                <td className="num">{order.units.toLocaleString(locale)}</td>
                <td className="num">{money(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error && <p className="error small">{error}</p>}
      <div className="toolbar" style={{ marginTop: 8, marginBottom: 0 }}>
        {cursor ? (
          <button type="button" onClick={loadMore} disabled={loading || !app}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : (
          <span className="muted small">That is every matching order.</span>
        )}
      </div>
    </div>
  );
}

// No <StrictMode>: in development it mounts components twice, which would connect to the host twice.
createRoot(document.getElementById("root")!).render(<OrdersTable />);
