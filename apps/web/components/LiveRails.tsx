"use client";

import { Fragment } from "react";
import { capitalize, countWord } from "../lib/format.ts";
import { useLiveCatalog } from "./useCatalog.ts";

// The payment rails as the running server offers them (KOLY_RAILS). The root layout passes them in with the page; only
// when the server could not read its own configuration are they fetched in the browser, showing every rail until then.

type RailId = "elysium" | "hyperevm" | "hypercore" | "koly";

const ALL: { id: RailId; name: string; network: string; handover: string; gas: string }[] = [
  {
    id: "elysium",
    name: "Elysium",
    network: "eip155:99901",
    handover: "A signed HYPE transfer that Koly broadcasts, or the hash of a transfer you sent with the quote id as calldata.",
    gas: "HYPE",
  },
  {
    id: "hyperevm",
    name: "HyperEVM",
    network: "eip155:999",
    handover: "The same two options as Elysium, on HyperEVM.",
    gas: "HYPE",
  },
  {
    id: "hypercore",
    name: "HyperCore",
    network: "hypercore:mainnet",
    handover: "A signed spotSend of the quoted HYPE from your spot balance. Koly submits it to Hyperliquid.",
    gas: "None",
  },
  {
    id: "koly",
    name: "$KOLY on Elysium",
    network: "eip155:99901",
    handover: "A signed transfer(payTo, amount) on the $KOLY contract, or the hash of one you sent with the quote id after its arguments.",
    gas: "HYPE",
  },
];

/** Every rail the server takes. $KOLY is listed only when the server offers it (a token is set). */
function useRails() {
  const live = useLiveCatalog();
  if (live.state !== "ready" || live.data.rails.length === 0) return ALL.filter((r) => r.id !== "koly");
  const on = new Set(live.data.rails.map((r) => r.id));
  return ALL.filter((r) => on.has(r.id));
}

/** "Elysium, HyperEVM or HyperCore", from the HYPE rails the server takes. */
export function RailNames({ bold = false }: { bold?: boolean }) {
  const rails = useRails().filter((r) => r.id !== "koly");
  return (
    <>
      {rails.map((r, i) => (
        <Fragment key={r.id}>
          {i > 0 ? (i === rails.length - 1 ? " or " : ", ") : null}
          {bold ? <b>{r.name}</b> : r.name}
        </Fragment>
      ))}
    </>
  );
}

export function RailsHeading() {
  const n = useRails().length;
  return <>{n === 1 ? "One rail, one fee" : `${capitalize(countWord(n))} rails, one fee`}</>;
}

export function RailsTable() {
  const rails = useRails();
  return (
    <table className="book book--stack">
      <caption className="visually-hidden">Payment rails</caption>
      <thead>
        <tr>
          <th scope="col">Rail</th>
          <th scope="col">Network id</th>
          <th scope="col">What you hand over</th>
          <th scope="col">Gas</th>
        </tr>
      </thead>
      <tbody>
        {rails.map((r) => (
          <tr key={r.network}>
            <th scope="row">{r.name}</th>
            <td data-label="Network id">
              <code>{r.network}</code>
            </td>
            <td data-label="What you hand over">{r.handover}</td>
            <td data-label="Gas">{r.gas}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
