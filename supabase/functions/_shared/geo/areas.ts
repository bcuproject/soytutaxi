// Buenos Aires neighbourhoods. A pickup that is only a neighbourhood needs the door (the bot asks); a drop-off may
// be just the neighbourhood (owner, 1 Dec): it is priced to the neighbourhood's centre and the door is sorted on the way.
const fold = (x: string) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();

/** Buenos Aires neighbourhoods: a name that is only one of these isn't a place a car can go to. */
const BARRIOS = ["agronomia", "almagro", "balvanera", "barracas", "belgrano", "boedo", "caballito", "chacarita", "coghlan", "colegiales",
  "constitucion", "flores", "floresta", "la boca", "boca", "la paternal", "paternal", "liniers", "mataderos", "monte castro", "montserrat", "monserrat",
  "nueva pompeya", "pompeya", "nunez", "palermo", "palermo soho", "palermo hollywood", "palermo chico", "parque avellaneda", "parque chacabuco",
  "parque chas", "parque patricios", "puerto madero", "recoleta", "retiro", "saavedra", "san cristobal", "san nicolas", "san telmo", "velez sarsfield",
  "versalles", "villa crespo", "villa del parque", "villa devoto", "devoto", "villa general mitre", "villa lugano", "lugano", "villa luro",
  "villa ortuzar", "villa pueyrredon", "villa real", "villa riachuelo", "villa santa rita", "villa soldati", "villa urquiza", "microcentro",
  "centro", "once", "abasto", "las canitas", "barrio norte", "congreso", "tribunales", "capital", "capital federal", "caba"];

/** The neighbourhood, if the text is nothing but its name ("Recoleta", "a Palermo", "el centro"). */
export function areaOnly(text: string, zoneNames: string[] = []): string | null {
  const t = fold(text).replace(/^(a |al |en |por |el |la |barrio (de )?)+/, "").replace(/[.,!?]+$/, "").trim();
  const zone = zoneNames.find((z) => fold(z) === t);
  if (zone) return zone;
  return BARRIOS.includes(t) ? text.trim().replace(/^(a |al |en |por |el |la )/i, "").replace(/^\p{L}/u, (c) => c.toUpperCase()) : null;
}
