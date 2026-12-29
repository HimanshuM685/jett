// The docs sidebar, in reading order. Each href is a folder under app/docs with a page.mdx.
export const NAV: { title: string; pages: [string, string][] }[] = [
  { title: "Start", pages: [["/docs", "Welcome"], ["/docs/getting-started", "Getting started"], ["/docs/chat", "Chat"], ["/docs/how-it-works", "How Jett works"]] },
  { title: "Contribute", pages: [["/docs/nodes", "Add your computer"], ["/docs/nodes/troubleshooting", "Troubleshooting"]] },
  {
    title: "Use the API",
    pages: [
      ["/docs/api/keys", "API keys and credit"],
      ["/docs/api/x402", "Pay per call with x402"],
      ["/docs/api/receipts", "Receipts"],
      ["/docs/api/errors", "Errors"],
      ["/docs/api/agents", "For agents"],
    ],
  },
  { title: "Accounts", pages: [["/docs/accounts", "Sign-in and wallets"], ["/docs/accounts/money", "Top up, withdraw, send"]] },
  { title: "Run your own Jett", pages: [["/docs/self-host", "Deploy"], ["/docs/self-host/security", "Security"]] },
  { title: "Reference", pages: [["/docs/reference/models", "Models and prices"], ["/docs/reference/configuration", "Configuration"]] },
];
