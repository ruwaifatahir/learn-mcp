import { useApp, useHostStyles, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";

/**
 * The order form, shown with open_order_form (src/orders.ts). The user picks a
 * customer and products from their own company's lists (from the tool
 * result), and "Create order" calls create_order through the host, as the
 * signed-in user.
 *
 * The form never sends a price: create_order charges each product's catalog
 * price at the moment it saves, so the total here is only an estimate. And
 * the press of the button is the user's own confirmation; the model doesn't
 * place the order on its own.
 *
 * Only the standard MCP Apps client (@modelcontextprotocol/ext-apps) is used,
 * nothing Claude-only or ChatGPT-only, so the same page works in both.
 */

// The shapes of open_order_form's and create_order's structuredContent (their outputSchemas in src/orders.ts).
type Line = { product: string; quantity: number };
type Form = {
  customers: { name: string; email: string }[];
  products: { name: string; price: number }[];
  truncated: boolean;
  prefill: { customer_email?: string; items: Line[]; left_out: number };
};
type CreatedOrder = { order_number: string; order_date: string; customer: string; lines: unknown[]; total: number };
type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };

const textOf = (result: ToolResult) => (result.content ?? []).map((block) => block.text ?? "").join("\n").trim();
const emptyLine = (): Line => ({ product: "", quantity: 1 });

function OrderForm() {
  const [toolResult, setToolResult] = useState<ToolResult>();
  const [hostContext, setHostContext] = useState<McpUiHostContext>();
  const [form, setForm] = useState<Form>();
  const [loadError, setLoadError] = useState<string>();
  const [customer, setCustomer] = useState(""); // the chosen customer's email
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState<CreatedOrder>();

  // Connect to the host, with the handlers set before connecting.
  const { app, error: connectError } = useApp({
    appInfo: { name: "Stockroom order form", version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => setToolResult(result);
      createdApp.onhostcontextchanged = (changed) => setHostContext((previous) => ({ ...previous, ...changed }));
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

  // Fill the form from the tool result: the lists, and whatever the user had
  // already told the model, which the server matched against those lists.
  useEffect(() => {
    if (!toolResult) return;
    const data = toolResult.structuredContent as Form | undefined;
    if (toolResult.isError || !data || !Array.isArray(data.customers) || !Array.isArray(data.products)) {
      setLoadError(textOf(toolResult) || "The order form couldn't be loaded.");
      return;
    }
    setForm(data);
    setCustomer(data.prefill.customer_email ?? "");
    setLines(data.prefill.items.length ? data.prefill.items : [emptyLine()]);
  }, [toolResult]);

  // Check the form before it is sent. create_order checks everything again.
  const prices = new Map(form?.products.map((p) => [p.name, p.price]) ?? []);
  const chosen = lines.filter((line) => line.product);
  const estimate = chosen.reduce((sum, line) => sum + (prices.get(line.product) ?? 0) * line.quantity, 0);
  let problem: string | undefined;
  if (!customer) problem = "Choose a customer.";
  else if (chosen.length === 0) problem = "Add at least one product.";
  else if (new Set(chosen.map((line) => line.product)).size < chosen.length) problem = "Each product may appear once. Add the quantities into one line.";
  else if (!chosen.every((line) => Number.isInteger(line.quantity) && line.quantity >= 1 && line.quantity <= 10_000)) problem = "Quantities must be whole numbers from 1 to 10,000.";

  function update(index: number, change: Partial<Line>) {
    setLines((previous) => previous.map((line, i) => (i === index ? { ...line, ...change } : line)));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!app || problem || sending) return; // sending: no second order from a double click
    setSending(true);
    setError(undefined);
    try {
      const result = await app.callServerTool({ name: "create_order", arguments: { customer, items: chosen } });
      const order = result.structuredContent as CreatedOrder | undefined;
      if (result.isError || !order?.order_number) {
        // create_order explains what to fix (an unknown product, say); show it as it is.
        setError(textOf(result) || "The order wasn't saved.");
        return;
      }
      setCreated(order);
      // Tell the model, without posting a message in the chat, so it knows
      // which order now exists if the user asks about it next.
      if (app.getHostCapabilities()?.updateModelContext) {
        await app
          .updateModelContext({
            content: [{ type: "text", text: `The user created order ${order.order_number} for ${order.customer} (total ${order.total}) with the order form.` }],
          })
          .catch(() => undefined);
      }
    } catch {
      setError("The order couldn't be sent. Check the orders before trying again: it may have been saved.");
    } finally {
      setSending(false);
    }
  }

  if (connectError) return <p className="error">This screen couldn't connect to the chat. Tell the assistant the order details instead.</p>;
  if (!toolResult) return <p className="muted">Loading the order form…</p>;
  if (!form) return <p className="error">{loadError}</p>;

  if (created) {
    return (
      <div className="card" role="status">
        <h2 className="success">Order {created.order_number} created</h2>
        <p>
          {created.customer}, dated {created.order_date}: {created.lines.length} line{created.lines.length === 1 ? "" : "s"}, total {money(created.total)}.
        </p>
        <button type="button" onClick={() => { setCreated(undefined); setLines([emptyLine()]); }}>
          Enter another order
        </button>
      </div>
    );
  }

  const leftOut = form.prefill.left_out;
  return (
    <form className="card" onSubmit={submit}>
      <h2>New order</h2>
      {leftOut > 0 && (
        <p className="small error">
          {leftOut === 1 ? "One name from the chat isn't" : `${leftOut} names from the chat aren't`} in your company's lists, so{" "}
          {leftOut === 1 ? "it was" : "they were"} left out. Pick from the lists below.
        </p>
      )}
      {form.truncated && <p className="small muted">Only the first customers and products by name are listed. For others, ask in the chat.</p>}

      <p>
        <label>
          Customer{" "}
          <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
            <option value="">Choose…</option>
            {form.customers.map((c) => (
              <option key={c.email} value={c.email}>{c.name} ({c.email})</option>
            ))}
          </select>
        </label>
      </p>

      <table>
        <caption>Order lines</caption>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">Quantity</th>
            <th scope="col" className="num">Price</th>
            <th scope="col"><span className="visually-hidden">Remove</span></th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, i) => (
            <tr key={i}>
              <td>
                <select aria-label={`Product, line ${i + 1}`} value={line.product} onChange={(e) => update(i, { product: e.target.value })}>
                  <option value="">Choose…</option>
                  {form.products.map((p) => (
                    <option key={p.name} value={p.name}>{p.name}</option>
                  ))}
                </select>
              </td>
              <td className="num">
                <input
                  aria-label={`Quantity, line ${i + 1}`}
                  type="number" min={1} max={10_000} step={1}
                  value={line.quantity}
                  onChange={(e) => update(i, { quantity: Number(e.target.value) })}
                  style={{ width: 90 }}
                />
              </td>
              <td className="num">{line.product ? money(prices.get(line.product) ?? 0) : ""}</td>
              <td>
                <button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                  ✕
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="toolbar" style={{ marginTop: 8 }}>
        <button type="button" disabled={lines.length >= 50} onClick={() => setLines([...lines, emptyLine()])}>
          Add a line
        </button>
        <span className="muted">
          Estimated total <strong>{money(estimate)}</strong> (charged at the catalog price when saved)
        </span>
      </div>

      {(error || problem) && <p className={error ? "error" : "muted small"}>{error ?? problem}</p>}
      <button type="submit" className="primary" disabled={!app || Boolean(problem) || sending}>
        {sending ? "Creating…" : "Create order"}
      </button>
    </form>
  );
}

// No <StrictMode>: in development it mounts components twice, which would connect to the host twice.
createRoot(document.getElementById("root")!).render(<OrderForm />);
