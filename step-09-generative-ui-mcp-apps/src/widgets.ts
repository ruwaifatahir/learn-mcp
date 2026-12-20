import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";

// Each widget is one self-contained HTML file (React, the MCP Apps client and
// the styles all inlined), built from widgets/ by `npm run build:widgets`.
// The host's sandbox blocks loading scripts from anywhere else, so nothing
// may be left to fetch.
import orderFormHtml from "../widgets/dist/order-form.html";
import ordersTableHtml from "../widgets/dist/orders-table.html";
import salesChartHtml from "../widgets/dist/sales-chart.html";

// The address of each widget page. The tool that shows a page names it in
// _meta.ui.resourceUri (src/orders.ts). Hosts cache a page by this address:
// after a deploy, claude.ai and ChatGPT kept showing the old sales chart,
// even in a new chat. So when you change a widget (or theme.css, which all
// three share), raise the -vN here, then refresh the tools in each client.
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table-v2.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart-v4.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form-v2.html";

/**
 * Registers the three widget pages as MCP Apps resources. A tool names one in
 * its `_meta.ui.resourceUri` (src/orders.ts); when that tool returns, the host
 * reads the page and shows it in a sandboxed iframe.
 *
 * These pages hold no company's data: the same HTML for everyone, so they are
 * safe to cache for every caller. The data reaches a widget only in the tool
 * result, which the tool scoped to the caller's company (book lesson 20.6).
 * No `csp` domains are declared: the page needs no network of its own, and
 * the default is to block everything. Anything a widget wants later it gets
 * by calling a tool through the host, as the signed-in user.
 */
export function registerWidgets(server: McpServer): void {
  registerAppResource(
    server,
    "Orders table",
    ORDERS_TABLE_URI,
    { description: "The orders table list_orders shows: one page of orders, newest first, with Load more. For seeing individual orders." },
    async () => ({
      contents: [{ uri: ORDERS_TABLE_URI, mimeType: RESOURCE_MIME_TYPE, text: ordersTableHtml }],
    }),
  );

  registerAppResource(
    server,
    "Sales chart",
    SALES_CHART_URI,
    { description: "The sales chart get_sales_summary shows: revenue over months, or the top products or customers. For totals and trends." },
    async () => ({
      contents: [{ uri: SALES_CHART_URI, mimeType: RESOURCE_MIME_TYPE, text: salesChartHtml }],
    }),
  );

  registerAppResource(
    server,
    "Order form",
    ORDER_FORM_URI,
    { description: "The order form open_order_form shows: pick a customer and products, then Create order calls create_order. For entering a new order." },
    async () => ({
      contents: [{ uri: ORDER_FORM_URI, mimeType: RESOURCE_MIME_TYPE, text: orderFormHtml }],
    }),
  );
}
