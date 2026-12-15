import Link from "next/link";
import type { SkillView } from "../lib/catalog.ts";
import { Denomination } from "./Denomination.tsx";

/** One line of the ledger: the skill, what it does, and its fee. */
export function SkillLine({ skill }: { skill: SkillView }) {
  return (
    <li className="entry">
      <div className="entry__what">
        <Link className="entry__name" href={`/skills/${skill.agent}/${skill.slug}`}>
          {skill.name}
        </Link>
        <code className="entry__id">{skill.id}</code>
        <p className="entry__summary">{skill.summary}</p>
      </div>
      <div className="entry__fee">
        <Denomination priceUsd={skill.priceUsd} suffix="per call" />
      </div>
    </li>
  );
}

/** The ruled header and lines of a skill ledger. */
export function SkillLedger({ skills, label }: { skills: SkillView[]; label: string }) {
  return (
    <div className="ledger">
      <div className="ledger__head" aria-hidden="true">
        <span>Skill</span>
        <span>Fee</span>
      </div>
      <ul className="ledger__lines" aria-label={label}>
        {skills.map((s) => (
          <SkillLine key={s.id} skill={s} />
        ))}
      </ul>
    </div>
  );
}
