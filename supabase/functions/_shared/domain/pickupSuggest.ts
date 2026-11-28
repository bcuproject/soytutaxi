// Suggested pickup time for a trip TO the airport, from the passenger's departure time.
//   pickup = departure − time at the airport (check-in + security) − drive − traffic allowance − safety margin,
//   rounded down to 5 minutes. International flights need longer at the airport than domestic ones.
import { localToUtc, utcToLocalDate, utcToLocalTime } from "./time.ts";

/** Argentine airports (IATA): a flight to one of these is domestic. */
export const AR_AIRPORTS = new Set(["AEP", "EZE", "COR", "MDZ", "BRC", "IGR", "FTE", "USH", "SLA", "TUC", "NQN", "REL", "CRD", "RGL",
  "MDQ", "BHI", "ROS", "SFN", "PSS", "JUJ", "CTC", "LUQ", "RES", "CNQ", "PRA", "SDE", "VDM", "PMY", "EQS", "AFA", "RCU", "RGA", "UAQ",
  "IRJ", "RSA", "ESQ", "CPC", "VLG", "SST", "OYA", "CVH", "TDL", "GPO", "LGS", "VME"]);

export interface PickupSuggestionCfg {
  checkinDomesticMin: number;      // time at the airport before a domestic departure
  checkinInternationalMin: number; // … before an international departure
  marginMin: number;               // extra safety on top
  peakExtraPercent: number;        // traffic: drive time × this % more in rush hours (weekdays)
}
export const DEFAULT_PICKUP_CFG: PickupSuggestionCfg = { checkinDomesticMin: 120, checkinInternationalMin: 180, marginMin: 10, peakExtraPercent: 35 };

export interface PickupSuggestion {
  pickupAt: string;        // ISO UTC
  pickupLocalDate: string; // YYYY-MM-DD (may be the day before a very early flight)
  pickupLocalTime: string; // HH:MM
  departureAt: string;
  international: boolean;
  checkinMin: number;
  driveMin: number;
  trafficMin: number;
  marginMin: number;
}

/** Rush hours (local, weekdays): 07:00–10:00 and 17:00–20:00. */
export function isPeak(utc: Date, tz?: string): boolean {
  const local = utcToLocalTime(utc, tz);
  const day = new Date(`${utcToLocalDate(utc, tz)}T12:00:00Z`).getUTCDay();
  if (day === 0 || day === 6) return false;
  return (local >= "07:00" && local < "10:00") || (local >= "17:00" && local < "20:00");
}

export function suggestPickup(departureAt: Date, international: boolean, driveMin: number,
  cfg: PickupSuggestionCfg = DEFAULT_PICKUP_CFG, tz?: string): PickupSuggestion {
  const checkinMin = international ? cfg.checkinInternationalMin : cfg.checkinDomesticMin;
  const arriveBy = departureAt.getTime() - checkinMin * 60_000;
  // Traffic depends on when the drive happens: first guess without traffic, then add it if that's rush hour.
  const plain = new Date(arriveBy - (driveMin + cfg.marginMin) * 60_000);
  const trafficMin = isPeak(plain, tz) || isPeak(new Date(arriveBy), tz) ? Math.ceil(driveMin * cfg.peakExtraPercent / 100 / 5) * 5 : 0;
  let pickup = arriveBy - (driveMin + trafficMin + cfg.marginMin) * 60_000;
  pickup = Math.floor(pickup / 300_000) * 300_000;   // round down to 5 minutes
  const at = new Date(pickup);
  return {
    pickupAt: at.toISOString(), pickupLocalDate: utcToLocalDate(at, tz), pickupLocalTime: utcToLocalTime(at, tz),
    departureAt: departureAt.toISOString(), international, checkinMin, driveMin, trafficMin, marginMin: cfg.marginMin,
  };
}

/** A local date + "HH:MM" departure → Date (UTC). */
export function departureFromLocal(date: string, time: string, tz?: string): Date {
  return localToUtc(date, time, tz);
}
