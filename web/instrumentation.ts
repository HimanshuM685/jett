// Runs once when the web server starts. With the treasury key set, it pays node earnings to
// each owner's wallet and settles withdrawals every 5 minutes.
const EVERY_MS = 5 * 60 * 1000;

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || !process.env.JETT_TREASURY_SECRET) return;
  const { payouts } = await import("./scripts/payout.mjs");
  const { settleWithdrawals } = await import("./lib/withdraw");
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await settleWithdrawals();
      await payouts({ log: (m: string) => console.log(`payouts: ${m}`) });
    } catch (e) {
      console.error(`payouts: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 30_000);
  setInterval(tick, EVERY_MS).unref();
}
