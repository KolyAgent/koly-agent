"use client";

import { useEffect, useState } from "react";
import { Coin } from "./Coin.tsx";

// The large mark rising over the hero's horizon. It turns slowly on its own, and is tossed whenever someone runs
// a question at the counter (the counter dispatches "koly:toss" on window).

const LAYERS = 10;

export function HeroCoin() {
  const [tosses, setTosses] = useState(0);
  useEffect(() => {
    const onToss = () => setTosses((n) => n + 1);
    window.addEventListener("koly:toss", onToss);
    return () => window.removeEventListener("koly:toss", onToss);
  }, []);
  return (
    <div className="hero-coin" aria-hidden="true">
      <div className="hero-coin__spin">
        <div key={tosses} className={tosses > 0 ? "hero-coin__toss is-tossed" : "hero-coin__toss"}>
          {Array.from({ length: LAYERS }, (_, i) => (
            <div key={i} className="hero-coin__edge" style={{ transform: `translateZ(${(i - LAYERS / 2) * 1.1}px)` }}>
              <Coin size={180} />
            </div>
          ))}
          <div className="hero-coin__face hero-coin__face--front">
            <Coin size={180} />
          </div>
          <div className="hero-coin__face hero-coin__face--back">
            <Coin size={180} />
          </div>
        </div>
      </div>
    </div>
  );
}
