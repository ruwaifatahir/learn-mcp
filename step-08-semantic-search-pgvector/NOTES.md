Live MCP URL: https://learn-mcp-step-08.hausofagents.workers.dev/mcp

Done when: My MCP server can answer each company's sales-policy questions by meaning, citing the document and line, saying plainly when the policies don't cover a question, and finding products by description, all inside the signed-in company's own data (shared or dedicated database), with a retrieval question set in CI that catches the search getting worse.

What I want to learn: vector indexes and new cf cli

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 B, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A (14/15)

Missed: 9 (answered B, key C). At 2,000 passages a scan is fast and exact, so leave the index for later; `ef_search` tunes the index once it is used, it doesn't make the planner choose it. Domain 5 (5.1). Re-read 19.14.

Defence video: <link>

## Retrieval results

Model: @cf/baai/bge-m3 (1,024 dimensions). Threshold: 0.55 (book starts at 0.5).

- Found in the top three: 10/10. Abstained when it should: 2/2 (`npm run eval:retrieval`, on dev and on production).
- Why 0.55: the weakest right answer scored 0.638 (damaged goods), the closest off-topic question 0.441 (wifi). 0.55 sits between them.
- CI uses the test embedder (test-lexicon-v1, threshold 0.3) through the real `search_sales_policy` tool: 10/10 and 2/2.
- Words vs meaning: on pack-size questions ("200g") meaning missed one that words found. No hybrid search yet, because the question set shows no gain.

## Index and cost

- At today's size (15 passages per company) Postgres does an exact scan: 0.25 ms. The HNSW index only pays off from a few thousand passages per company (30,000 rows: 230 ms exact, 2 ms with the index).
- Postgres ignored the index at every size until migration 0011 kept vectors inside their rows (`STORAGE PLAIN`).
- Per 1,000 passages: about 16 MB (rows + index), roughly $0.006 a month on Neon Launch; embedding costs about 27 neurons (about $0.0003), well inside the free 10,000 a day.

## Screenshots

- `claude.png`: Dunes, 15% discount needs the sales manager (Discounts, line 6), then an abstention (working from home).
- `claude_1.png`: Dunes, product search by meaning (UHT Milk 1L, Rusk 400g).
- `claude_2.png`: Rivers, same 15% question gets its own rule: maximum 12% (Discounts, line 7).
- `chatgpt.png`: Rivers, chilled goods return only on the day of purchase (Returns, line 7).
- `chatgpt_1.png`: Rivers, abstention (delivery drivers' dress code).
- `chatgpt_2.png`: Rivers, product search by meaning (Red Lentils, Basmati Rice).

## Reflection

What I learnt: concise distance and similarity
What was hard: indexes
What I would learn on my own: indexes in detail
