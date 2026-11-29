/** Codes used everywhere inside the NFL planner and in its JSON responses. */
export const NFL_TEAM_CODES = [
  "ARI",
  "ATL",
  "BAL",
  "BUF",
  "CAR",
  "CHI",
  "CIN",
  "CLE",
  "DAL",
  "DEN",
  "DET",
  "GB",
  "HOU",
  "IND",
  "JAX",
  "KC",
  "LAC",
  "LAR",
  "LV",
  "MIA",
  "MIN",
  "NE",
  "NO",
  "NYG",
  "NYJ",
  "PHI",
  "PIT",
  "SEA",
  "SF",
  "TB",
  "TEN",
  "WAS",
] as const;

export type NflTeamCode = (typeof NFL_TEAM_CODES)[number];

const teamCodes = new Map<string, NflTeamCode>(NFL_TEAM_CODES.map((code) => [code, code]));

export function parseTeamCode(value: string): NflTeamCode {
  const code = teamCodes.get(value);
  if (!code) {
    throw new Error(`Unknown NFL team code: ${value}`);
  }
  return code;
}

function fromSource(
  value: string,
  source: string,
  aliases: Readonly<Record<string, NflTeamCode>>,
): NflTeamCode {
  const code = value.trim().toUpperCase();
  try {
    return parseTeamCode(aliases[code] ?? code);
  } catch {
    throw new Error(`Unknown ${source} team code: ${value}`);
  }
}

export function fromElwayCode(value: string): NflTeamCode {
  return fromSource(value, "ELWAY", { LA: "LAR", JAC: "JAX" });
}

export function fromEspnCode(value: string): NflTeamCode {
  return fromSource(value, "ESPN", { LA: "LAR", WSH: "WAS" });
}

export function fromKalshiCode(value: string): NflTeamCode {
  return fromSource(value, "Kalshi", { LA: "LAR", JAC: "JAX", WSH: "WAS" });
}

const poolTeamNames = {
  CARDINALS: "ARI",
  FALCONS: "ATL",
  RAVENS: "BAL",
  BILLS: "BUF",
  PANTHERS: "CAR",
  BEARS: "CHI",
  BENGALS: "CIN",
  BROWNS: "CLE",
  COWBOYS: "DAL",
  BRONCOS: "DEN",
  LIONS: "DET",
  PACKERS: "GB",
  TEXANS: "HOU",
  COLTS: "IND",
  JAGUARS: "JAX",
  JAGS: "JAX",
  CHIEFS: "KC",
  CHARGERS: "LAC",
  RAMS: "LAR",
  RAIDERS: "LV",
  DOLPHINS: "MIA",
  VIKINGS: "MIN",
  PATRIOTS: "NE",
  PATS: "NE",
  SAINTS: "NO",
  GIANTS: "NYG",
  JETS: "NYJ",
  EAGLES: "PHI",
  STEELERS: "PIT",
  SEAHAWKS: "SEA",
  "49ERS": "SF",
  NINERS: "SF",
  BUCCANEERS: "TB",
  BUCS: "TB",
  TITANS: "TEN",
  COMMANDERS: "WAS",
} satisfies Record<string, NflTeamCode>;

export function fromPoolTeamName(value: string): NflTeamCode {
  return fromSource(value, "pool", poolTeamNames);
}
