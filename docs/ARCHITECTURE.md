# How Jett works

This is the longer version of the README's "How it works" section. It's for anyone who wants to review the design or change the code. We cover the parts first, then follow one call from start to finish, then what happens when something fails, and last how nodes get paid.

## The parts

```mermaid
flowchart LR
    subgraph callers["Callers"]
        dev["Developer or app<br/>(API key)"]
        agent["Agent with a wallet<br/>(no account)"]
    end
    web["Web app<br/>sign-in, top-up, keys"]
    coord["Coordinator<br/>prices, routes, counts tokens,<br/>charges, signs receipts"]
    db[("Postgres<br/>balances, keys, jobs, payouts")]
    subgraph nodes["Contributor machines"]
        n1["jett-node + llama-server"]
        n2["jett-node + llama-server"]
    end
    fac["x402 facilitator<br/>(stellar.007575.xyz)"]
    stellar[("Stellar testnet<br/>USDC")]
    payout["Payouts, every 5 minutes<br/>(web app, or the script)"]

    dev -->|chat request| coord
    agent -->|chat request + payment| coord
    web --> coord
    web --> db
    coord --> db
    coord <-->|"jobs over WebSocket<br/>(the node dials out)"| n1
    coord <--> n2
    coord -->|verify and settle payments| fac
    fac --> stellar
    payout --> db
    payout -->|plain USDC payments| stellar
```

The **coordinator** (`crates/jett-coordinator`) is a Rust server built on axum. It's the only part that takes requests from callers. It prices each call, holds or checks the payment, picks a node, counts the answer's tokens, charges for them, and signs a receipt. It never holds model weights, and it never holds anyone's Stellar key. The files are:

- `lib.rs`: the settings, the shared state and the routes
- `chat.rs`: one chat call, from request to receipt
- `nodes.rs`: connected nodes: their connection, heartbeat and country, and picking one for a job
- `credits.rs`: balances and top-ups
- `x402.rs`: the payment protocol
- `catalog.rs`: the models, with their prices and tokenizers
- `db.rs`: every Postgres query
- `proto.rs`: the messages to and from nodes
- `main.rs`: reads the settings, starts the server and the refund sweep

A **node** ([its own repository, jett-node](https://github.com/HimanshuM685/jett-node)) runs on a contributor's machine next to an OpenAI-compatible model server, usually `llama-server`. It opens a WebSocket to the coordinator, so it works behind NAT, and is told which models its owner picked on the site. It downloads each one from Hugging Face, checks its SHA-256, has `llama-server` load it, and reports back, so the owner can follow it on the Contributing page. A change on the page reaches it at the next heartbeat, within 20 seconds. From then on it passes each job it receives to the model server and sends back the result. It knows nothing about payments. `./start.sh` runs everything: an installed `llama-server` with the graphics chip if there is one, or else a container with it, and the node in a container of its own. The two sides send each other JSON over WebSocket text frames. [API.md](API.md#ws-node-node-protocol) describes the messages, and each repository has its own copy of the types in a `proto.rs`, with the same test pinning the JSON.

The **web app** (`web/`) is a Next.js app. It handles sign-in (Google through Neon Auth, or a Stellar wallet through Freighter), each account's wallet, top-ups, withdrawals, API keys, node tokens, the public contributors page and the docs at `/docs`. For a top-up, the browser talks to a route in the web app, and that route forwards the payment to the coordinator. It proves which user is signed in with a password only the two of them share, `JETT_INTERNAL_TOKEN`. That's a plain secret, not a token on Stellar. In Docker the two run in one container, which makes a fresh one each time it starts.

**Chat** (`/chats`) uses the same path. The web app checks the session, saves the question, answers the browser at once, and calls the coordinator in the background for that user. The page asks for the answer every second until it's there. The coordinator charges it like any credit call. A chat sends at most 20,480 tokens, answer included (`chatWindow` in `web/lib/models.ts`), or what the nodes online take if that's less. When it outgrows that, the web app first has the model sum up the older messages, in a call charged like any other, and saves the summary with the last message it covers. From then on the model gets the start of what the person wrote before (the first message and the newest, about 500 tokens, because small models mostly sum up their own answers), the summary and the messages since. In windows under 8,192 tokens, or if that call fails, the oldest messages are left out instead. After a call that took too long, the next five questions don't try again. The web app only estimates tokens. The coordinator counts them, and only for calls from the web app it drops the oldest messages that still don't fit (`summed_up` in the request tells it to keep the summary, and not to search the web for it), gives up the room for sources when the question needs it, and limits the answer to a quarter of what the nodes take.

**Long calls** (up to 500,000 tokens) need care in a few places. Each node says how long a call it takes for each model, from its memory and its measured reading speed, and `nodes.rs` only picks nodes that can take the call. The time allowed grows by a second for every 25 prompt tokens and for every 10 answer tokens allowed above 1,024, and so does the hold on the caller's credit, so the refund sweep doesn't return it in the middle. A conversation goes back to the node that answered it last while that node is online, because its model server still has the text in memory and reads only what's new. That memory of who answered is lost when the coordinator restarts, which only costs time.

**Postgres** holds everything that has to survive a restart. The schema is in `db/migrations`, and the coordinator applies it when it starts. The web app and the payout script read and write the same tables.

The **facilitator** is an x402 service for Stellar at [stellar.007575.xyz](https://stellar.007575.xyz/docs). Its address is a constant in `x402.rs`, and it needs no key. The coordinator sends it the signed payment to verify, and later to settle. Settling means the facilitator submits the transfer to Stellar and pays the network fee. The coordinator never builds a Stellar transaction for a call.

The **payouts** (`web/scripts/payout.mjs`) are the only part that spends from the treasury. If the web app has the treasury's key in `JETT_TREASURY_SECRET`, it runs them every 5 minutes (`web/instrumentation.ts`) and lets people withdraw credit. Without the key, the operator runs the script by hand, with the key in the environment for that run only, and withdrawals are off.

## Following one call

```mermaid
sequenceDiagram
    autonumber
    participant C as Caller
    participant J as Coordinator
    participant D as Postgres
    participant N as Node
    participant F as Facilitator

    C->>J: POST /v1/chat/completions
    J->>J: count prompt tokens, work out the most it can cost
    alt with an API key
        J->>D: take that amount from the balance, record a hold
    else without a key (x402)
        J-->>C: 402 with the price
        C->>J: same request + PAYMENT-SIGNATURE
        J->>F: verify the payment
    end
    J->>J: add facts and web search results to the question
    J->>N: job over WebSocket
    N-->>J: answer
    J->>J: count the answer's tokens itself
    alt with an API key
        J->>D: end the hold, charge tokens used, refund the rest, record the job
    else without a key (x402)
        J->>F: settle (the USDC moves on Stellar)
        J->>D: record the job
    end
    J-->>C: answer + signed receipt
```

Here's the same thing in words.

1. **The request arrives.** The model has to be in the catalog, or the caller gets a 404. The coordinator cleans up the request. It turns streaming off, sets `max_tokens` to 1024 if it's missing, caps it at the model's limit, and forwards only a fixed list of fields. That way a caller can't make a node do more work than they're paying for.

2. **It works out the price.** The coordinator counts the prompt with the model's own tokenizer. It adds `max_tokens` to get the most the call could use, which we call the reservation. If that's more than the model's context, the caller gets a 400. The price of the reservation is `ceil(reservation × price per 1,000 tokens / 1000)`, in USDC's smallest unit. Without an API key it's at least 0.01 USDC, the smallest payment the facilitator takes.

3. **It makes sure it will be paid.** This step depends on how the caller pays.
   - With an API key, one SQL statement takes the full price from the balance and writes a row in `holds`. If the balance is too low, the caller gets a 402 that says "insufficient credit".
   - Without a key, a request with no payment gets a 402 with the price. When it comes back with a payment, the coordinator first checks that the caller agreed to exactly our terms: amount, asset, receiving account and network. It refuses a payment it has already seen. Then it asks the facilitator to verify it.

   Either way, no node has done any work yet.

4. **It looks the question up.** Unless the caller switched it off, the coordinator adds sources to the question (`ground.rs`): its own facts about Jett, x402, Stellar and USDC, and what a TinyFish web search finds. This happens after the money is secured, so nobody can use our searches for free. The price was worked out with room for 2,000 more tokens, so it doesn't depend on what's found. Text from web pages loses its angle brackets, because every model's control tokens start with one. The sources go next to the newest question, and the node is chosen by the original messages, so a follow-up still goes to the node that has the chat loaded. If the search fails, the question is answered without it.

5. **It picks a node.** It looks for a node that serves the model and has a free slot, and picks one of them at random. A follow-up in a conversation (the messages already hold an answer) goes to the node that answered before, if it has a free slot.

6. **It sends the job.** If the node returns an error, drops its connection or doesn't answer within `JETT_JOB_TIMEOUT_SECS`, the coordinator tries another node, up to three in all. Without an API key, all the tries together get 180 seconds, because the facilitator only takes payments signed for 300 seconds or less, and 120 of those are kept for verifying and settling. Nothing has been charged yet, so trying again is safe.

7. **It counts the answer.** An answer with no text and no tool calls counts as a failure. Otherwise the coordinator counts the answer's tokens with the model's tokenizer: the text plus any tool calls. That count, plus the prompt, is what gets billed, capped at the reservation. The node reports its own count too. We only compare it and log the node if the two differ by more than 20%; it never changes the bill. If counting fails for some reason, the caller gets a 500 and pays nothing.

8. **It charges.** With an API key, the charge is the price of the tokens counted, plus the search fee after the first 50 searches of the day, and the rest of the hold goes back. Without a key, the coordinator asks the facilitator to settle. That's the moment the USDC actually moves, and it returns a Stellar transaction hash. The x402 charge is the full reservation, because that's what the caller signed.

9. **It writes the receipt and the record.** The coordinator signs this line with its ed25519 key:

   ```
   jett-receipt-v3|job|payer|node payout address|model|tokens|sha256(request)|sha256(answer)|x402 tx|time
   ```

   Anyone can check the signature against `GET /pubkey`. In one database transaction, the coordinator ends the hold, refunds what wasn't used, and writes the job: what was charged, the node owner's share (`JETT_NODE_SHARE`, 80% by default), Jett's fee and the receipt. Only then does the caller get the answer. If the database is down after an x402 payment was taken, the caller still gets the answer, and the coordinator keeps trying to save the job for about an hour. A restart in that time loses it: look for `EARNINGS NOT SAVED` in the log.

A node can't raise its pay by lying about token counts. It can still pad a real answer with extra text, up to `max_tokens`. We don't catch that yet.

## When things go wrong

We built every failure path so that money is taken only for an answer the caller actually got. The guards in the code are Rust values that undo their work when they're dropped: `Dispatch` frees the node's slot, `PayGuard` releases the payment, `Hold` refunds the credit. Even a request cancelled halfway cleans up after itself.

### A node fails

If a node errors, disconnects or times out, the job moves to another node. If all three attempts fail, the caller gets a 502 or a 504. Nothing is charged: the hold is refunded, or the x402 payment is never settled. The caller can send the same signed payment again until it expires.

When a caller hangs up or a job times out, the coordinator sends the node a cancel message, and the node stops its local request. The node also gets the timeout with each job and enforces it on its side, in case its model server hangs. A result only counts if it comes from the node the job was sent to.

### The payment service has trouble

Sometimes the facilitator refuses to settle after a good answer. Then the answer is withheld, the caller gets a 402, and that payment stays marked as used.

Sometimes it never got the settlement at all: the connection was refused, it hit a rate limit, or the facilitator was busy. When it's busy, the coordinator waits 5 seconds and asks once more. If that doesn't work, the caller gets a 502 and can use the same payment again.

Sometimes we can't tell whether the transfer went through, for example after a timeout. If the facilitator says it sent the transfer but lost sight of it, the coordinator waits 5 seconds and asks once more. If we still don't know, the caller gets a 424 with the transaction hash if we have one, and no new price, because the transfer may still land. The caller should check that transaction before paying again. A top-up in this state isn't credited automatically. The coordinator logs `TOP-UP OUTCOME UNKNOWN` with the payer, and the operator checks Stellar and adds the credit by hand.

Each signed payment is identified by the address and nonce of its signed Stellar authorization. It can't buy two answers.

### The coordinator itself stops

On a normal shutdown (SIGTERM), the coordinator stops taking new requests and finishes the ones in flight. Docker Compose gives it 8 minutes for that. If you raise `JETT_JOB_TIMEOUT_SECS`, raise `stop_grace_period` with it.

If it crashes in the middle of a call, the caller's hold is still in the `holds` table. A sweep runs at start and then every minute. It refunds any hold older than the longest a call can take: three times `JETT_JOB_TIMEOUT_SECS`, plus two minutes. If the call somehow finishes after its hold was refunded, it charges nothing and returns a 503.

The list of connected nodes and the record of used payments live in memory, so a restart forgets them. Nodes reconnect on their own. A payment that was already spent still can't be used again: the database accepts each Stellar transaction once, for one call or one top-up.

## Accounts and nodes

People sign in one of two ways, and every account has exactly one wallet, kept in `accounts.payout_address`:

- **Wallet.** The browser asks for a challenge (`GET /api/wallet/challenge`), Freighter signs it (SEP-53), and `POST /api/wallet/signin` checks the signature and sets an HTTP-only cookie for 30 days. The challenge names the host and expires after 5 minutes. Nothing is stored: the nonce and the cookie are HMACs under a key derived from `NEON_AUTH_COOKIE_SECRET`. The account id is `stellar:<address>`, and that address is the account's wallet.
- **Google**, through Neon Auth. The first time, the web app creates a wallet and stores its key encrypted with `JETT_WALLET_KEY` (`wallet_secret_enc`). On testnet it is funded by friendbot and given a USDC trustline. The dashboard can top up (x402, signed by the server), withdraw and send from it.

API keys and node tokens are shown once. We store only their SHA-256 hash.

A node connects with a node token. The coordinator looks up who owns it, and refuses the node with a 403 until the owner's account has a wallet. While it is connected, the coordinator pings it every 20 seconds, writes the time to its row in `node_sessions`, and drops it after a minute of silence or once its token is revoked. The `node_status` view turns those rows into status, uptime and downtime. If the coordinator crashes, a session counts as over at the last time it was seen. The country comes from the address NGINX passes in `X-Real-IP`, looked up in a file inside the image; only the two-letter code is stored. The payouts check more before they pay: the account must exist, hold a USDC trustline, and not insist on a memo.

We never keep a separate "amount owed" number that could drift. What a contributor is owed is always worked out from the records: everything they earned in `jobs`, minus every payout that wasn't marked failed. That's the `contributor_totals` view.

## Withdrawals

Unspent credit can go back to the account's wallet (`web/lib/withdraw.ts`). In one transaction, the amount comes off `accounts.balance` (it can't go below zero, and credit held for a running call isn't in the balance) and a `pending` row with the payment's hash goes into `withdrawals`. Then the treasury sends the payment. If Stellar rejects it, the row becomes `failed` and the credit comes back, once. If the outcome is unknown, the 5-minute loop looks the hash up: found means `sent`; not found after the payment's time limit means `failed` and the credit comes back. Withdrawals have their own table, so they never change what a node owner is owed.

## Paying nodes

```mermaid
stateDiagram-v2
    direction LR
    [*] --> pending: hash saved, then sent
    pending --> sent: found on Stellar
    pending --> failed: rejected, or not on Stellar after its time limit
    sent --> [*]
    failed --> [*]: still owed, paid again next run
```

The web app runs the payout every 5 minutes with the key in `JETT_TREASURY_SECRET`, or the operator runs `web/scripts/payout.mjs` with it in `JETT_TREASURY_SECRET` or `STELLAR_SECRET`. It refuses to start if that key doesn't belong to `JETT_PAY_TO`, or if the payout asset isn't the token callers pay in. Here's what it does:

1. It settles earlier payouts still marked `pending`. If the transaction is on Stellar, they become `sent` (or `failed`, if it failed there). If it isn't there and its 5-minute time limit has passed, it can never land, so they become `failed`. If it could still land, the script stops and asks you to run it again in a few minutes.
2. It builds one transaction with a payment for each person owed at least `JETT_PAYOUT_MIN`, up to 100 people. It skips addresses that can't receive USDC, and checks that the treasury holds enough.
3. It saves the rows as `pending`, with the transaction's hash, before sending anything. It does this under a table lock and only if everyone is still owed that much, so two runs at once can't pay the same earnings. Then it sends.
4. If Stellar rejects the transaction because of some of the addresses, those people are left out and everyone else is paid in a fresh transaction straight away. If it's rejected for any other reason, the run stops. If the outcome is unknown, the rows stay `pending` for the next run.

So a crash at any point can't pay anyone twice. A `pending` row already counts as paid. And the transaction's time limit means that, sooner or later, we know for certain whether it landed.

## Who can do what

This is the honest picture today.

| Who | What they can do |
|---|---|
| The coordinator's operator | Read every prompt and answer, withhold answers, sign false receipts (they hold the signing key), change balances and earnings in the database, and keep the treasury's money until payouts run. |
| A node's operator | Read the prompts sent to their node and return wrong answers. They can't earn more than the caller reserved, and lying about token counts changes nothing. |
| A caller | Spend only what they sign or hold in credit. They can't make a node do more work than they paid for, reuse a payment, or get an answer without paying. |
| The facilitator | See payments before the network does, and refuse to settle them. It also lists every settled payment (payer, treasury, amount) in its [public log](https://stellar.007575.xyz/logs). |

## Known gaps

Jett is custodial. Credit lives in our database, the treasury holds the money, and contributors depend on the operator running payouts. And none of this has run on testnet yet.

A leaked node token lets anyone act as that account's node until its owner revokes it. Nodes don't put up any stake.

We count prompt tokens as the caller wrote them, not over the chat template the model server builds around them, which we don't charge for. So our prompt count runs about 20 to 25 tokens below the model server's. Our count of the answer matched the model server's to within one token in our test with real models.

Nothing checks that a node really runs the model it names.

Answers aren't streamed. The coordinator speaks plain HTTP and WebSocket, so TLS has to come from a proxy in front of it (NGINX, see `deploy/nginx.conf`).

A caller who hangs up just before the answer arrives pays nothing, even though the node did the work.

## What's next

- Lock down the node's containers further (read-only, no extra privileges).
- Spot-check nodes with known prompts at temperature 0 and compare the answers. That's a spot check, not a proof.
- Stream answers, in the API and in the chat.
- Later: split models too big for one machine across several, and offer stronger guarantees on attested hardware.
