// The Freighter browser extension.
import * as freighter from "@stellar/freighter-api";

/** Asks twice: Freighter's library says no after 2 seconds of silence, and a browser just opened can be slower. */
export async function installed(): Promise<boolean> {
  return (await freighter.isConnected()).isConnected || (await freighter.isConnected()).isConnected;
}

async function checkNetwork(passphrase: string) {
  const net = await freighter.getNetworkDetails();
  if (net.networkPassphrase !== passphrase) {
    throw new Error(`Switch Freighter to ${passphrase.includes("Test") ? "Testnet" : "Mainnet"}, then try again.`);
  }
}

/** The account Freighter is on, asking the person to share it if they haven't yet. */
export async function connect(passphrase: string): Promise<string> {
  const access = await freighter.requestAccess();
  if (access.error || !access.address) throw new Error(access.error?.message ?? "Freighter didn't share an account.");
  await checkNetwork(passphrase);
  return access.address;
}

/** The account Freighter already shares with this site, without opening anything. null: none, or it's locked. */
export async function connected(passphrase: string): Promise<string | null> {
  if (!(await freighter.isAllowed()).isAllowed) return null;
  const { address } = await freighter.getAddress();
  if (!address) return null;
  await checkNetwork(passphrase);
  return address;
}
