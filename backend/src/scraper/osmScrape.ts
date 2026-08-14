/**
 * osmScrape.ts — reusable OSM scrape logic
 *
 * Imported by:
 *   - src/scraper/osm.ts     (CLI: `npm run scrape:osm`)
 *   - src/routes/cron.ts     (Vercel cron: POST /api/cron/scrape-osm)
 *   - .github/workflows/scrape.yml
 *
 * OSM types scraped:
 *   amenity, shop, tourism, leisure, healthcare, office  — standard POIs
 *   craft     — distilleries (rum!), cigar factories, artisans
 *   historic  — forts, castles, memorials, colonial buildings
 *   sport     — baseball stadiums, pitches, gyms (baseball is HUGE in Cuba)
 *   natural   — beaches (playas), caves (cuevas), reefs, peaks (Sierra Maestra)
 */

import prisma from '../db';
import { CUBA_PROVINCES } from '../config';
import { ListingType } from '@prisma/client';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface OsmTags {
  [key: string]: string | undefined;
  // Names
  'name:es'?: string;
  name?: string;
  'name:en'?: string;
  alt_name?: string;
  old_name?: string;
  // Primary tag keys
  amenity?: string;
  shop?: string;
  tourism?: string;
  leisure?: string;
  office?: string;
  healthcare?: string;
  craft?: string;
  historic?: string;
  sport?: string;
  natural?: string;
  building?: string;
  // Contact
  phone?: string;
  'contact:phone'?: string;
  'phone:mobile'?: string;
  fax?: string;
  email?: string;
  'contact:email'?: string;
  website?: string;
  'contact:website'?: string;
  'contact:instagram'?: string;
  'contact:facebook'?: string;
  'contact:twitter'?: string;
  'contact:youtube'?: string;
  whatsapp?: string;
  'contact:whatsapp'?: string;
  // Address
  'addr:street'?: string;
  'addr:housenumber'?: string;
  'addr:city'?: string;
  'addr:province'?: string;
  'addr:postcode'?: string;
  // Description
  description?: string;
  'description:es'?: string;
  'description:en'?: string;
  opening_hours?: string;
  // Business-specific
  cuisine?: string;
  'diet:cuban'?: string;
  'diet:vegetarian'?: string;
  stars?: string;
  rooms?: string;
  capacity?: string;
  operator?: string;
  'operator:type'?: string;  // private / state / cooperative
  brand?: string;
  // Knowledge graph
  wikidata?: string;
  wikipedia?: string;
  image?: string;
  'wikimedia_commons'?: string;
  // Accessibility
  wheelchair?: string;
  internet_access?: string;
}

interface OsmNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
  tags: OsmTags;
}

interface OsmWay {
  type: 'way';
  id: number;
  center: { lat: number; lon: number };
  tags: OsmTags;
}

type OsmElement = OsmNode | OsmWay;

export interface ScrapeOptions {
  province?: string;
  type?:     string;
  limit?:    number;
  dryRun?:   boolean;
  log?:      (msg: string) => void;
}

export interface ScrapeResult {
  created: number;
  updated: number;
  skipped: number;
  total:   number;
}

// ─── Province coordinate map ──────────────────────────────────────────────────

export function coordsToProvince(lat: number, lon: number): string {
  if (lat < 22.15 && lon < -81.5)  return 'Isla de la Juventud';
  if (lon < -83.10) return 'Pinar del Río';
  if (lon < -82.60) return 'Artemisa';
  if (lon < -82.20) return 'La Habana';
  if (lon < -81.90) return 'Mayabeque';
  if (lon < -80.90) return 'Matanzas';
  if (lon < -80.40) return lat > 22.20 ? 'Villa Clara' : 'Cienfuegos';
  if (lon < -79.50) return 'Sancti Spíritus';
  if (lon < -78.70) return 'Ciego de Ávila';
  if (lon < -77.00) return 'Camagüey';
  if (lon < -76.40) return lat > 20.50 ? 'Las Tunas' : 'Granma';
  if (lon < -75.60) return lat > 20.30 ? 'Holguín' : 'Granma';
  if (lon < -75.10) return 'Santiago de Cuba';
  return 'Guantánamo';
}

// ─── Category map ─────────────────────────────────────────────────────────────
// Maps every OSM tag value we care about → { category (Spanish), ListingType }

const CATEGORY_MAP: Record<string, { category: string; type: ListingType }> = {
  // ── Amenity ──────────────────────────────────────────────────────────────
  restaurant:            { category: 'Restaurante',           type: 'BUSINESS'    },
  cafe:                  { category: 'Café',                  type: 'BUSINESS'    },
  bar:                   { category: 'Bar',                   type: 'BUSINESS'    },
  fast_food:             { category: 'Comida Rápida',         type: 'BUSINESS'    },
  food_court:            { category: 'Patio de Comidas',      type: 'BUSINESS'    },
  ice_cream:             { category: 'Heladería',             type: 'BUSINESS'    },
  pub:                   { category: 'Pub',                   type: 'BUSINESS'    },
  biergarten:            { category: 'Cervecería',            type: 'BUSINESS'    },
  hotel:                 { category: 'Hotel',                 type: 'BUSINESS'    },
  hostel:                { category: 'Hostal',                type: 'BUSINESS'    },
  guest_house:           { category: 'Casa Particular',       type: 'BUSINESS'    },
  motel:                 { category: 'Motel',                 type: 'BUSINESS'    },
  hospital:              { category: 'Hospital',              type: 'BUSINESS'    },
  clinic:                { category: 'Clínica',               type: 'BUSINESS'    },
  pharmacy:              { category: 'Farmacia',              type: 'BUSINESS'    },
  dentist:               { category: 'Dentista',              type: 'BUSINESS'    },
  doctors:               { category: 'Médico',                type: 'BUSINESS'    },
  veterinary:            { category: 'Veterinaria',           type: 'BUSINESS'    },
  bank:                  { category: 'Banco',                 type: 'BUSINESS'    },
  bureau_de_change:      { category: 'Casa de Cambio',        type: 'BUSINESS'    },
  atm:                   { category: 'Cajero Automático',     type: 'BUSINESS'    },
  school:                { category: 'Escuela',               type: 'GOVERNMENT'  },
  university:            { category: 'Universidad',           type: 'GOVERNMENT'  },
  college:               { category: 'Instituto',             type: 'GOVERNMENT'  },
  kindergarten:          { category: 'Círculo Infantil',      type: 'GOVERNMENT'  },
  police:                { category: 'Policía',               type: 'GOVERNMENT'  },
  fire_station:          { category: 'Bomberos',              type: 'GOVERNMENT'  },
  post_office:           { category: 'Correos de Cuba',       type: 'GOVERNMENT'  },
  townhall:              { category: 'Ayuntamiento',          type: 'GOVERNMENT'  },
  government:            { category: 'Gobierno',              type: 'GOVERNMENT'  },
  courthouse:            { category: 'Tribunal',              type: 'GOVERNMENT'  },
  embassy:               { category: 'Embajada',              type: 'GOVERNMENT'  },
  immigration:           { category: 'Inmigración',           type: 'GOVERNMENT'  },
  place_of_worship:      { category: 'Iglesia / Templo',      type: 'BUSINESS'    },
  arts_centre:           { category: 'Centro de Arte',        type: 'BUSINESS'    },
  cinema:                { category: 'Cine',                  type: 'BUSINESS'    },
  theatre:               { category: 'Teatro',                type: 'BUSINESS'    },
  nightclub:             { category: 'Discoteca',             type: 'BUSINESS'    },
  library:               { category: 'Biblioteca',            type: 'GOVERNMENT'  },
  marketplace:           { category: 'Mercado',               type: 'BUSINESS'    },
  supermarket:           { category: 'Supermercado',          type: 'BUSINESS'    },
  fuel:                  { category: 'Gasolinera',            type: 'BUSINESS'    },
  car_wash:              { category: 'Car Wash',              type: 'BUSINESS'    },
  car_repair:            { category: 'Taller Mecánico',       type: 'BUSINESS'    },
  bus_station:           { category: 'Terminal de Ómnibus',   type: 'BUSINESS'    },
  ferry_terminal:        { category: 'Terminal de Ferry',     type: 'BUSINESS'    },
  airport:               { category: 'Aeropuerto',            type: 'BUSINESS'    },
  taxi:                  { category: 'Taxi',                  type: 'BUSINESS'    },
  bicycle_rental:        { category: 'Alquiler de Bicicletas',type: 'BUSINESS'    },
  car_rental:            { category: 'Renta de Autos',        type: 'BUSINESS'    },
  charging_station:      { category: 'Punto de Carga',        type: 'BUSINESS'    },
  social_facility:       { category: 'Instalación Social',    type: 'NGO'         },
  community_centre:      { category: 'Casa Comunitaria',      type: 'NGO'         },
  childcare:             { category: 'Guardería',             type: 'BUSINESS'    },
  // ── Shop ─────────────────────────────────────────────────────────────────
  bakery:                { category: 'Panadería',             type: 'BUSINESS'    },
  butcher:               { category: 'Carnicería',            type: 'BUSINESS'    },
  greengrocer:           { category: 'Frutería / Verdulería', type: 'BUSINESS'    },
  seafood:               { category: 'Pescadería',            type: 'BUSINESS'    },
  alcohol:               { category: 'Licorería',             type: 'BUSINESS'    },
  beverages:             { category: 'Bebidas',               type: 'BUSINESS'    },
  clothes:               { category: 'Tienda de Ropa',        type: 'BUSINESS'    },
  shoes:                 { category: 'Zapatería',             type: 'BUSINESS'    },
  electronics:           { category: 'Electrónica',           type: 'BUSINESS'    },
  mobile_phone:          { category: 'Tienda de Celulares',   type: 'BUSINESS'    },
  hardware:              { category: 'Ferretería',            type: 'BUSINESS'    },
  hairdresser:           { category: 'Peluquería',            type: 'BUSINESS'    },
  beauty:                { category: 'Salón de Belleza',      type: 'BUSINESS'    },
  art:                   { category: 'Galería de Arte',       type: 'BUSINESS'    },
  books:                 { category: 'Librería',              type: 'BUSINESS'    },
  music:                 { category: 'Tienda de Música',      type: 'BUSINESS'    },
  tobacco:               { category: 'Tabacalera',            type: 'BUSINESS'    },
  convenience:           { category: 'Bodega / Tienda',       type: 'BUSINESS'    },
  department_store:      { category: 'Tienda por Departamentos', type: 'BUSINESS' },
  furniture:             { category: 'Mueblería',             type: 'BUSINESS'    },
  gift:                  { category: 'Tienda de Regalos',     type: 'BUSINESS'    },
  jewelry:               { category: 'Joyería',               type: 'BUSINESS'    },
  optician:              { category: 'Óptica',                type: 'BUSINESS'    },
  // ── Tourism ───────────────────────────────────────────────────────────────
  museum:                { category: 'Museo',                 type: 'BUSINESS'    },
  gallery:               { category: 'Galería',               type: 'BUSINESS'    },
  attraction:            { category: 'Atracción Turística',   type: 'BUSINESS'    },
  artwork:               { category: 'Obra de Arte',          type: 'BUSINESS'    },
  viewpoint:             { category: 'Mirador',               type: 'BUSINESS'    },
  information:           { category: 'Información Turística', type: 'BUSINESS'    },
  camp_site:             { category: 'Campismo',              type: 'BUSINESS'    },
  caravan_site:          { category: 'Campismo',              type: 'BUSINESS'    },
  picnic_site:           { category: 'Área Recreativa',       type: 'BUSINESS'    },
  theme_park:            { category: 'Parque Temático',       type: 'BUSINESS'    },
  zoo:                   { category: 'Zoológico',             type: 'BUSINESS'    },
  aquarium:              { category: 'Acuario',               type: 'BUSINESS'    },
  // ── Leisure ───────────────────────────────────────────────────────────────
  park:                  { category: 'Parque',                type: 'BUSINESS'    },
  playground:            { category: 'Parque Infantil',       type: 'BUSINESS'    },
  sports_centre:         { category: 'Centro Deportivo',      type: 'BUSINESS'    },
  swimming_pool:         { category: 'Piscina',               type: 'BUSINESS'    },
  beach_resort:          { category: 'Resort de Playa',       type: 'BUSINESS'    },
  water_park:            { category: 'Parque Acuático',       type: 'BUSINESS'    },
  stadium:               { category: 'Estadio',               type: 'BUSINESS'    },
  fitness_centre:        { category: 'Gimnasio',              type: 'BUSINESS'    },
  miniature_golf:        { category: 'Mini Golf',             type: 'BUSINESS'    },
  marina:                { category: 'Marina Náutica',        type: 'BUSINESS'    },
  track:                 { category: 'Pista Deportiva',       type: 'BUSINESS'    },
  pitch:                 { category: 'Campo de Deportes',     type: 'BUSINESS'    },
  // ── Craft (artisans — very important in Cuba) ─────────────────────────────
  distillery:            { category: 'Destilería',            type: 'BUSINESS'    },  // Ron Havana Club!
  brewery:               { category: 'Cervecería Artesanal',  type: 'BUSINESS'    },
  winery:                { category: 'Bodega de Vinos',       type: 'BUSINESS'    },
  cigar:                 { category: 'Fábrica de Tabacos',    type: 'BUSINESS'    },
  ceramics:              { category: 'Cerámica / Alfarería',  type: 'BUSINESS'    },
  woodworker:            { category: 'Carpintería Artesanal', type: 'BUSINESS'    },
  shoemaker:             { category: 'Zapatero Artesanal',    type: 'BUSINESS'    },
  jeweller:              { category: 'Joyero Artesanal',      type: 'BUSINESS'    },
  tailor:                { category: 'Sastrería / Costurero', type: 'BUSINESS'    },
  photographer:          { category: 'Fotógrafo',             type: 'BUSINESS'    },
  painter:               { category: 'Pintor / Artista',      type: 'BUSINESS'    },
  bookbinder:            { category: 'Encuadernador',         type: 'BUSINESS'    },
  stonemason:            { category: 'Cantería',              type: 'BUSINESS'    },
  gardener:              { category: 'Jardinería',            type: 'BUSINESS'    },
  roofer:                { category: 'Techador',              type: 'BUSINESS'    },
  electrician:           { category: 'Electricista',          type: 'BUSINESS'    },
  plumber:               { category: 'Plomero',               type: 'BUSINESS'    },
  // ── Historic (Cuba has incredible Spanish colonial heritage) ──────────────
  fort:                  { category: 'Fortaleza Histórica',   type: 'GOVERNMENT'  },
  castle:                { category: 'Castillo',              type: 'GOVERNMENT'  },
  memorial:              { category: 'Memorial',              type: 'GOVERNMENT'  },
  monument:              { category: 'Monumento',             type: 'GOVERNMENT'  },
  ruins:                 { category: 'Ruinas Históricas',     type: 'GOVERNMENT'  },
  archaeological_site:   { category: 'Sitio Arqueológico',    type: 'GOVERNMENT'  },
  building_historic:     { category: 'Edificio Histórico',    type: 'BUSINESS'    },
  lighthouse:            { category: 'Faro',                  type: 'BUSINESS'    },
  watermill:             { category: 'Molino Histórico',      type: 'BUSINESS'    },
  battlefield:           { category: 'Campo de Batalla',      type: 'GOVERNMENT'  },
  tomb:                  { category: 'Tumba / Mausoleo',      type: 'BUSINESS'    },
  wayside_shrine:        { category: 'Ermita / Capilla',      type: 'BUSINESS'    },
  // ── Sport (baseball is Cuba's national sport!) ────────────────────────────
  baseball:              { category: 'Béisbol',               type: 'BUSINESS'    },
  boxing:                { category: 'Boxeo',                 type: 'BUSINESS'    },
  volleyball:            { category: 'Voleibol',              type: 'BUSINESS'    },
  swimming:              { category: 'Natación',              type: 'BUSINESS'    },
  athletics:             { category: 'Atletismo',             type: 'BUSINESS'    },
  basketball:            { category: 'Baloncesto',            type: 'BUSINESS'    },
  soccer:                { category: 'Fútbol',                type: 'BUSINESS'    },
  tennis:                { category: 'Tenis',                 type: 'BUSINESS'    },
  cycling:               { category: 'Ciclismo',              type: 'BUSINESS'    },
  judo:                  { category: 'Judo',                  type: 'BUSINESS'    },
  // ── Natural (beaches are Cuba's biggest draw) ────────────────────────────
  beach:                 { category: 'Playa',                 type: 'BUSINESS'    },
  cave:                  { category: 'Cueva / Caverna',       type: 'BUSINESS'    },
  spring:                { category: 'Manantial',             type: 'BUSINESS'    },
  reef:                  { category: 'Arrecife de Coral',     type: 'BUSINESS'    },
  peak:                  { category: 'Pico / Montaña',        type: 'BUSINESS'    },
  wetland:               { category: 'Humedal',               type: 'BUSINESS'    },
  bay:                   { category: 'Bahía',                 type: 'BUSINESS'    },
  hot_spring:            { category: 'Aguas Termales',        type: 'BUSINESS'    },
  waterfall:             { category: 'Cascada',               type: 'BUSINESS'    },
  // ── Office ────────────────────────────────────────────────────────────────
  ngo:                   { category: 'ONG',                   type: 'NGO'         },
  association:           { category: 'Asociación',            type: 'NGO'         },
  diplomatic:            { category: 'Embajada / Consulado',  type: 'GOVERNMENT'  },
  government_office:     { category: 'Oficina Gubernamental', type: 'GOVERNMENT'  },
  lawyer:                { category: 'Abogado / Notaría',     type: 'BUSINESS'    },
  company:               { category: 'Empresa',               type: 'BUSINESS'    },
  newspaper:             { category: 'Periódico / Medio',     type: 'BUSINESS'    },
  research:              { category: 'Instituto de Investigación', type: 'GOVERNMENT' },
  // ── Healthcare ───────────────────────────────────────────────────────────
  centre_de_sante:       { category: 'Centro de Salud',       type: 'BUSINESS'    },
  blood_bank:            { category: 'Banco de Sangre',       type: 'GOVERNMENT'  },
  rehabilitation:        { category: 'Rehabilitación',        type: 'BUSINESS'    },
  optometrist:           { category: 'Optometrista',          type: 'BUSINESS'    },
  physiotherapist:       { category: 'Fisioterapeuta',        type: 'BUSINESS'    },
  psychotherapist:       { category: 'Psicólogo',             type: 'BUSINESS'    },
};

export function getCategory(tags: OsmTags): { category: string; type: ListingType } {
  const keys = ['amenity', 'shop', 'tourism', 'leisure', 'craft', 'historic', 'sport', 'natural', 'healthcare', 'office'] as const;
  for (const key of keys) {
    const val = tags[key];
    if (!val) continue;
    const mapped = CATEGORY_MAP[val];
    if (mapped) return mapped;
    // Fallback by primary key
    const fallbacks: Record<string, { category: string; type: ListingType }> = {
      shop:       { category: 'Tienda',      type: 'BUSINESS'   },
      tourism:    { category: 'Turismo',     type: 'BUSINESS'   },
      leisure:    { category: 'Ocio',        type: 'BUSINESS'   },
      craft:      { category: 'Artesanía',   type: 'BUSINESS'   },
      historic:   { category: 'Patrimonio',  type: 'GOVERNMENT' },
      sport:      { category: 'Deportes',    type: 'BUSINESS'   },
      natural:    { category: 'Natural',     type: 'BUSINESS'   },
      healthcare: { category: 'Salud',       type: 'BUSINESS'   },
      office:     { category: 'Oficina',     type: 'BUSINESS'   },
    };
    if (fallbacks[key]) return fallbacks[key];
  }
  return { category: 'Negocio', type: 'BUSINESS' };
}

// ─── Tag extractors ───────────────────────────────────────────────────────────

export const extractName     = (t: OsmTags) =>
  t['name:es'] ?? t.name ?? t['name:en'] ?? t.alt_name ?? t.operator ?? t.brand ?? null;

export const extractPhone    = (t: OsmTags) =>
  t.phone ?? t['contact:phone'] ?? t['phone:mobile'] ?? null;

export const extractEmail    = (t: OsmTags) =>
  t.email ?? t['contact:email'] ?? null;

export const extractWebsite  = (t: OsmTags) => {
  // Prefer a proper website; fall back to social profiles
  if (t.website || t['contact:website']) return t.website ?? t['contact:website']!;
  if (t['contact:instagram']) return `https://instagram.com/${t['contact:instagram'].replace('@', '')}`;
  if (t['contact:facebook'])  return t['contact:facebook'];
  return null;
};

export const extractWhatsapp = (t: OsmTags) =>
  t.whatsapp ?? t['contact:whatsapp'] ?? null;

export const extractDesc     = (t: OsmTags) =>
  t['description:es'] ?? t.description ?? t['description:en'] ?? null;

export const extractAddress  = (t: OsmTags) => {
  const parts = [t['addr:housenumber'], t['addr:street']].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
};

export const extractCuisine  = (t: OsmTags) => t.cuisine ?? null;

export const extractStars    = (t: OsmTags) => {
  const s = t.stars ?? t['stars:official'];
  return s ? parseInt(s, 10) || null : null;
};

export const extractWikidata = (t: OsmTags) => t.wikidata ?? null;

// Collect photo URLs from OSM image / wikimedia_commons tags
export const extractPhotos   = (t: OsmTags): string[] => {
  const urls: string[] = [];
  if (t.image)                urls.push(t.image);
  if (t['wikimedia_commons']) {
    // Commons category or file — convert to a direct URL
    const c = t['wikimedia_commons'];
    if (!c.startsWith('Category:')) {
      urls.push(`https://commons.wikimedia.org/wiki/${encodeURIComponent(c)}`);
    }
  }
  return urls;
};

// ─── Overpass mirrors ─────────────────────────────────────────────────────────

const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

// All OSM primary tag keys that we want to scrape for Cuba
const ALL_TYPES = [
  'amenity', 'shop', 'tourism', 'leisure',
  'craft', 'historic', 'sport', 'natural',
  'healthcare', 'office',
];

function buildQuery(types: string[], limit: number): string {
  const bbox = '19.8,-85.0,23.3,-74.0';   // Cuba bounding box south,west,north,east
  const nodeLines = types.map(t => `  node[${t}](${bbox});`).join('\n');
  const wayLines  = types.map(t => `  way[${t}](${bbox});`).join('\n');
  return `[out:json][timeout:180][maxsize:536870912];\n(\n${nodeLines}\n${wayLines}\n);\nout center tags ${limit};`;
}

async function fetchOverpass(query: string, log: (m: string) => void): Promise<OsmElement[]> {
  let lastErr: Error | null = null;
  for (const endpoint of OVERPASS_MIRRORS) {
    try {
      log(`  → ${endpoint.split('/')[2]}...`);
      const resp = await fetch(endpoint, {
        method:  'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body:    `data=${encodeURIComponent(query)}`,
        signal:  AbortSignal.timeout(200_000),
      });
      if (!resp.ok) { log(`  ✗ HTTP ${resp.status}`); continue; }
      const json = await resp.json() as { elements: OsmElement[] };
      return json.elements ?? [];
    } catch (e: any) {
      lastErr = e;
      log(`  ✗ ${e.message}`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  throw lastErr ?? new Error('All Overpass mirrors failed');
}

// ─── Main export ──────────────────────────────────────────────────────────────

export async function runOsmScrape(opts: ScrapeOptions = {}): Promise<ScrapeResult> {
  const {
    province:  filterProvince = undefined,
    type:      filterType     = undefined,
    limit                     = 50_000,
    dryRun                    = false,
    log                       = console.log,
  } = opts;

  const queryTypes = filterType ? [filterType] : ALL_TYPES;

  log(`🗺️  OSM scrape — types:[${queryTypes.join(',')}] province:${filterProvince ?? 'all'} limit:${limit}${dryRun ? ' DRY-RUN' : ''}`);

  const elements = await fetchOverpass(buildQuery(queryTypes, limit), log);
  log(`   Raw elements: ${elements.length.toLocaleString()}`);

  const filtered = filterProvince
    ? elements.filter(el => {
        const lat = el.type === 'node' ? el.lat : el.center.lat;
        const lon = el.type === 'node' ? el.lon : el.center.lon;
        return coordsToProvince(lat, lon) === filterProvince ||
               el.tags['addr:province'] === filterProvince;
      })
    : elements;

  const named = filtered.filter(el => extractName(el.tags));
  log(`   After name filter: ${named.length.toLocaleString()}`);

  if (dryRun) {
    log('🔍 DRY-RUN — first 10 elements:');
    named.slice(0, 10).forEach(el => {
      const lat = el.type === 'node' ? el.lat : el.center.lat;
      const lon = el.type === 'node' ? el.lon : el.center.lon;
      const prov = el.tags['addr:province'] ?? coordsToProvince(lat, lon);
      const { category, type } = getCategory(el.tags);
      log(`  [${type}] ${extractName(el.tags)} — ${category} — ${prov}`);
    });
    return { created: 0, updated: 0, skipped: 0, total: 0 };
  }

  let created = 0, updated = 0, skipped = 0;

  for (let i = 0; i < named.length; i += 100) {
    const batch = named.slice(i, i + 100);

    await Promise.all(batch.map(async el => {
      const lat   = el.type === 'node' ? el.lat : el.center.lat;
      const lon   = el.type === 'node' ? el.lon : el.center.lon;
      const tags  = el.tags;
      const osmid = `osm:${el.type}:${el.id}`;
      const name  = extractName(tags);
      if (!name) { skipped++; return; }

      const rawProv    = tags['addr:province'] ?? coordsToProvince(lat, lon);
      const canonProv  = CUBA_PROVINCES.find(p =>
        p.toLowerCase() === rawProv.toLowerCase()
      ) ?? 'La Habana';
      const { category, type } = getCategory(tags);
      const photos = extractPhotos(tags);

      const data = {
        name,
        type,
        province:     canonProv,
        category,
        latitude:     lat,
        longitude:    lon,
        phone:        extractPhone(tags),
        email:        extractEmail(tags),
        website:      extractWebsite(tags),
        whatsapp:     extractWhatsapp(tags),
        address:      extractAddress(tags),
        city:         tags['addr:city']  ?? null,
        zipcode:      tags['addr:postcode'] ?? null,
        description:  extractDesc(tags),
        openinghours: tags.opening_hours ?? null,
        cuisine:      extractCuisine(tags),
        stars:        extractStars(tags),
        wikidata:     extractWikidata(tags),
        photos:       photos.length > 0 ? photos : undefined,
        language:     'es',
        active:       true,
        verified:     false,
      };

      try {
        const existing = await prisma.listing.findUnique({ where: { osmid } });
        if (existing) {
          await prisma.listing.update({ where: { osmid }, data });
          updated++;
        } else {
          await prisma.listing.create({ data: { ...data, osmid } });
          created++;
        }
      } catch {
        skipped++;
      }
    }));

    if ((i + 100) % 1000 === 0 || i + 100 >= named.length) {
      const done = Math.min(i + 100, named.length);
      log(`   ${done.toLocaleString()}/${named.length.toLocaleString()} — +${created} ~${updated} ✗${skipped}`);
    }
  }

  log(`✅ OSM done — created:${created} updated:${updated} skipped:${skipped}`);
  await prisma.$disconnect();
  return { created, updated, skipped, total: created + updated };
}
