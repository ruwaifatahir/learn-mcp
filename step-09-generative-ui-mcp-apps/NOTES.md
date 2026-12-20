Live MCP URL: https://learn-mcp-step-09.hausofagents.workers.dev/mcp

Done when: My MCP server shows Stockroom's sales data as React widgets inside the chat (an orders table, a sales chart and an order form), built only on the standard MCP Apps APIs so the same widgets work in Claude and ChatGPT, with every widget call going back through a tool that re-checks the signed-in company.

What I want to learn: how ui extension works, how widget communicates with mcp servers

Practice: 1 A, 2 B, 3 C, 4 B, 5 C, 6 B, 7 D, 8 A, 9 B, 10 C, 11 D, 12 A, 13 B, 14 C, 15 A (11/15)

Missed: 4 (I said B, key D; Domain 3, read 12.7), 5 (I said C, key A; Domain 8, read 20.3), 8 (I said A, key C; Domain 3, read 12.6), 13 (I said B, key D; Domain 2, read field guide F2)

## Widgets

| Widget | Tool that shows it | Calls back to the server |
| --- | --- | --- |
| Orders table (`ui://stockroom/orders-table-v2.html`) | `list_orders` | Load more calls `list_orders` with the next cursor |
| Sales chart (`ui://stockroom/sales-chart-v4.html`) | `get_sales_summary` | By month / product / customer calls `get_sales_summary` again |
| Order form (`ui://stockroom/order-form-v2.html`) | `open_order_form` (read-only) | Create order calls `create_order`; the server prices every line |

- Built with Vite and `vite-plugin-singlefile` into one self-contained HTML file per widget (`npm run build:widgets`), with no outside scripts or styles, because the sandbox blocks them.
- Widgets hold no company data. Data reaches a widget only in a tool result, and the server works out the company again on every call.

## Test results

| Check | claude.ai | ChatGPT (web) |
| --- | --- | --- |
| Table renders, Load more works | Yes | Yes |
| Chart renders, regroup works | Yes | Yes |
| Form prefilled, Create order saves | Yes (SO-1423) | Yes (SO-1424) |
| Follows the dark theme | Yes | Yes |
| Model learns of the new order (`updateModelContext`) | No | Yes |

## Differences between clients

- ChatGPT opened the order form by itself. Claude loads connector tools on demand, so it saved an order straight away (SO-1422) until I made the tool descriptions stricter, and opened the form only when I asked for it.
- Both cache a widget page by its `ui://` address. After a redeploy I gave the chart a new address (`-v2`, `-v3`, then `-v4` with every page raised once), then refreshed the tools (Claude: Refresh tools list; ChatGPT: Plugins, the app, Settings, Refresh tools).
- ChatGPT gives the chart a slightly shorter frame, so a small scrollbar shows inside it. Claude grows the frame to fit.
- The Create order button was hard to read in Claude's dark theme (white on light grey); it now uses the host's inverse colours.
- Both models also repeat the table rows as text under the widget.
- Bugs found while testing and fixed: a clipped y-axis label, clipped "Nov 202", an inner scrollbar from the hidden screen-reader table, an old answer overwriting a newer one when regrouping fast, and the last two month labels running together in ChatGPT.

## Screenshots

- `claude.png`: Dunes, orders table after Load more (40 of 421).
- `claude_1.png`: Dunes, sales by month as a line chart.
- `claude_2.png`: Dunes, order form after saving (SO-1423, Chai Corner, 7,300.00).
- `chatgpt.png`: Dunes, orders table after Load more (40 of 423).
- `chatgpt_1.png`: Dunes, sales by month for 2026 with the label fix.
- `chatgpt_2.png`: Dunes, order form after saving (SO-1424, Green Valley Mart, 15,200.00).

## Reflection

What I learnt: how widgets are used for building interactive mcp apps
What was hard: nothng
What I would learn on my own: ui extension spec in detail
