Live /mcp URL: https://learn-mcp-step-04.hausofagents.workers.dev/mcp

Project defence video: https://www.loom.com/share/bd72a51eaa32485a90dca3e1c2af14ea

Done when: Company staff can sign in to my MCP server through Claude and ChatGPT. Each user belongs to a company, and company admins have more permissions than regular staff. Staff can access their company's notes but cannot access another company's notes. I can demonstrate that these behaviors work through actual sign-in and authorization tests.

By the end I want to understand: How to add authentication and authorization to a Cloudflare-based MCP server using Better Auth, so I can explain how it works. I also want to understand how multi-tenant MCP servers work and how they keep each company's data isolated. What the role of cloudflare bindings.

What I learned: How to use better auth with D1 to add authentication and authorization to MCP servers. How better auth organization plugin works. How CIMD and DCR works. How Oauth in general works and learnt about common vulnerabilities.How auth server discovery works. 

What was hard: This step core which was authentication was hard for me. Although I've added authentication and authorization in apps multiple times but never really understood what was happnening. This step forced me to actually look what's actually happening so I went one step back actually learned how oauth flow works and all the relevant topics. Now I do have basic understanding how the whole process works so the code was very easy to review, I know what option does what, what code does what. 

Next on my own: I will study MCP authorization spec, security best practices, and how better auth plugin system works and how mcp, oauth, cimd, and jwt plugins internally work. 