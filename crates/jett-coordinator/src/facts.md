<!-- What the models are told about things they can't know: Jett itself, and x402, which is newer than they are.
Each section: a heading with the words that call for it (whole words or phrases, separated by commas),
then `title | url`, then the facts. `only` before the heading's words: no web search is needed as well.
Everything here costs tokens in every answer that uses it, so keep it short. ground.rs reads this file. -->

## only jett, this website, this site, this service, who are you, what are you, who made you, what can you do, which model are you
Jett | https://github.com/HimanshuM685/jett
Jett is a network where people share their computers to run open AI models, and others pay to use them. You are an open AI model answering through Jett.
People chat on the website after signing in, or call the API, which works like OpenAI's chat completions API: POST /v1/chat/completions, models listed at GET /v1/models.
Price: 0.10 USDC per million tokens, question and answer counted together. The first 50 web searches a day are free, then 0.005 USDC each.
Two ways to pay: credit topped up in advance and used with an API key, or x402 per call with no account, at least 0.01 USDC per call.
Payments are in USDC on the Stellar test network (testnet), so it is test money without real value.
Whoever runs a node (a computer that answers) earns 80% of the token price of each answer. They start it with ./start.sh from the jett-node repository, using a node token from the Contributing page.
Every answer has a receipt signed by Jett, which anyone can check.

## x402, http 402
x402 | https://x402.org
x402 is an open standard for paying over HTTP, started by Coinbase in 2025. It uses the HTTP status code 402 "Payment Required".
How it works: a client asks for something, the server replies 402 with the price and how to pay, the client sends the request again with a signed payment, and the server delivers after checking it. A facilitator can check the payment and settle it on a blockchain for the server.
It needs no account and no API key, so programs and AI agents can pay for single API calls, usually in stablecoins such as USDC.

## stellar, soroban, xlm, lumen, lumens
Stellar | https://stellar.org
Stellar is a public blockchain for payments and issuing assets, launched in 2014 by Jed McCaleb and Joyce Kim. The non-profit Stellar Development Foundation supports it.
Its own currency is the lumen (XLM). Transactions settle in about 5 seconds and cost a small fraction of a cent.
Soroban is Stellar's smart contract platform. Contracts are written in Rust and compiled to WebAssembly. It went live on the main network in 2024.

## usdc, usd coin
USDC | https://www.circle.com/usdc
USDC (USD Coin) is a stablecoin issued by Circle. One USDC is meant to be worth one US dollar, and is backed by cash and short-term US government debt. It exists on many blockchains, including Ethereum, Solana, Base and Stellar.
