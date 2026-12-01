// Deterministic mock / fake data generator route.
// $0 cost: pure CPU, no external services, no @faker-js/faker dependency.
// All randomness flows through mulberry32(seed) so identical (seed, count, type,
// locale, fields) produce identical output. The 1h Cloudflare Cache layer
// guarantees downstream callers see byte-identical responses anyway.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { withCache, json, err } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";

// ---------------------------------------------------------------------------
// PRNG — mulberry32. Tiny, fast, fully deterministic. State is a single u32.
// ---------------------------------------------------------------------------

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashStringToSeed(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seedFromParam(raw: string): number {
  if (/^-?\d+$/.test(raw)) return Number(raw) >>> 0;
  return hashStringToSeed(raw);
}

function pick<T>(rng: Rng, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)]!;
}

function pickInt(rng: Rng, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

function chance(rng: Rng, p: number): boolean {
  return rng() < p;
}

// ---------------------------------------------------------------------------
// Locale pools. Each locale gets its own first/last names, streets, cities,
// domains, companies, products so the output feels native. Pools are
// intentionally small — this is a mock generator, not a name dictionary.
// ---------------------------------------------------------------------------

const LOCALES = ["en", "es", "fr", "de", "it", "ja", "pt_BR"] as const;
type Locale = (typeof LOCALES)[number];

interface LocalePools {
  firstNames: string[];
  lastNames: string[];
  streets: string[];
  cities: string[];
  countries: { name: string; code: string }[];
  domains: string[];
  companies: string[];
  companySuffixes: string[];
  catchPhrases: string[];
  bs: string[];
  industries: string[];
  products: string[];
  productCategories: string[];
  brands: string[];
  colors: string[];
  materials: string[];
  merchants: string[];
  txCategories: string[];
  txCurrencies: string[];
  timezones: string[];
  loremWords: string[];
  cardCountries: string[];
}

const POOLS: Record<Locale, LocalePools> = {
  en: {
    firstNames: ["James", "Mary", "Robert", "Patricia", "John", "Jennifer", "Michael", "Linda", "David", "Elizabeth", "William", "Barbara", "Richard", "Susan", "Joseph", "Jessica", "Thomas", "Sarah", "Charles", "Karen"],
    lastNames: ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez", "Hernandez", "Lopez", "Gonzalez", "Wilson", "Anderson", "Thomas", "Taylor", "Moore", "Jackson", "Martin"],
    streets: ["Main", "Oak", "Pine", "Maple", "Cedar", "Elm", "Washington", "Lake", "Hill", "Park", "Walnut", "Spring", "North", "South", "River", "Forest", "Highland", "Sunset", "Madison", "Jefferson"],
    cities: ["Springfield", "Riverside", "Franklin", "Greenville", "Bristol", "Clinton", "Fairview", "Salem", "Madison", "Georgetown", "Arlington", "Ashland", "Chester", "Marion", "Oxford", "Burlington", "Manchester", "Milton", "Newport", "Lebanon"],
    countries: [
      { name: "United States", code: "US" }, { name: "United Kingdom", code: "GB" }, { name: "Canada", code: "CA" },
      { name: "Australia", code: "AU" }, { name: "Ireland", code: "IE" }, { name: "New Zealand", code: "NZ" },
    ],
    domains: ["example.com", "demo.io", "test.dev", "sample.net", "mock.app", "faker.co", "mail.org"],
    companies: ["Acme", "Globex", "Initech", "Umbrella", "Hooli", "Stark", "Wayne", "Wonka", "Cyberdyne", "Pied Piper", "Vandelay", "Massive Dynamic", "Soylent", "Tyrell", "Aperture", "Black Mesa", "Nakatomi", "Oceanic", "Gringotts", "Oscorp"],
    companySuffixes: ["Inc", "LLC", "Ltd", "Corp", "Group", "Holdings", "Partners", "Industries", "Systems", "Co"],
    catchPhrases: ["Innovative synergy", "Cutting-edge solutions", "Scalable paradigms", "Disruptive ecosystems", "Seamless experiences", "Robust architectures", "Future-proof platforms", "Enterprise-grade tools", "Customer-centric delivery", "Mission-critical insights"],
    bs: ["leverage agile frameworks", "drive clicks-and-mortar convergence", "synergize vertical platforms", "incentivize efficient supply-chains", "disintermediate next-generation ROI", "transition bleeding-edge bandwidth", "monetize mission-critical e-business", "engineer 24/7 methodologies", "optimize back-end deliverables", "reintermediate distributed schemas"],
    industries: ["Software", "Finance", "Healthcare", "Retail", "Energy", "Manufacturing", "Education", "Telecom", "Logistics", "Media"],
    products: ["Wireless Headphones", "Mechanical Keyboard", "USB-C Hub", "Standing Desk", "Webcam Cover", "Travel Mug", "Notebook", "Desk Lamp", "Bluetooth Speaker", "Mouse Pad", "Backpack", "Water Bottle", "Coffee Grinder", "Yoga Mat", "Power Bank", "Monitor Arm", "Cable Organizer", "Phone Stand", "Smart Plug", "LED Strip"],
    productCategories: ["Electronics", "Office", "Home", "Kitchen", "Outdoor", "Sports", "Books", "Toys", "Beauty", "Garden"],
    brands: ["Northpeak", "Aurora", "Vellum", "Halcyon", "Quanta", "Lumen", "Crestwood", "Ferro", "Orbital", "Plexus"],
    colors: ["Black", "White", "Gray", "Navy", "Olive", "Burgundy", "Teal", "Cream", "Charcoal", "Tan", "Coral", "Indigo"],
    materials: ["Aluminum", "Plastic", "Steel", "Bamboo", "Leather", "Glass", "Cotton", "Silicone", "Wood", "Ceramic"],
    merchants: ["Amazon", "Best Buy", "Target", "Whole Foods", "Costco", "Walmart", "Starbucks", "Uber", "Lyft", "Apple Store"],
    txCategories: ["groceries", "dining", "travel", "electronics", "subscription", "fuel", "health", "entertainment", "utilities", "transfer"],
    txCurrencies: ["USD", "EUR", "GBP", "CAD", "AUD"],
    timezones: ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Europe/London", "Australia/Sydney"],
    loremWords: ["lorem", "ipsum", "dolor", "sit", "amet", "consectetur", "adipiscing", "elit", "sed", "do", "eiusmod", "tempor", "incididunt", "ut", "labore", "et", "dolore", "magna", "aliqua", "enim", "ad", "minim", "veniam", "quis", "nostrud", "exercitation", "ullamco", "laboris", "nisi", "aliquip", "ex", "ea", "commodo", "consequat", "duis", "aute", "irure", "reprehenderit", "voluptate", "velit", "esse", "cillum", "fugiat", "nulla", "pariatur", "excepteur", "sint", "occaecat", "cupidatat", "non", "proident", "sunt", "culpa", "officia", "deserunt", "mollit", "anim", "id", "est", "laborum"],
    cardCountries: ["US", "GB", "CA", "AU"],
  },
  es: {
    firstNames: ["Carlos", "María", "José", "Ana", "Luis", "Carmen", "Juan", "Rosa", "Antonio", "Isabel", "Miguel", "Pilar", "Pedro", "Dolores", "Manuel", "Concepción", "Francisco", "Mercedes", "David", "Josefa"],
    lastNames: ["García", "Rodríguez", "González", "Fernández", "López", "Martínez", "Sánchez", "Pérez", "Gómez", "Martín", "Jiménez", "Ruiz", "Hernández", "Díaz", "Moreno", "Álvarez", "Romero", "Alonso", "Navarro", "Torres"],
    streets: ["Mayor", "Del Sol", "del Carmen", "Real", "Constitución", "Libertad", "Arenal", "San Juan", "del Río", "del Mar", "Castillo", "Cervantes", "Alcalá", "Reyes Católicos", "Plaza España"],
    cities: ["Madrid", "Barcelona", "Valencia", "Sevilla", "Zaragoza", "Málaga", "Bilbao", "Granada", "Valladolid", "Murcia", "Salamanca", "Santander", "Toledo", "Córdoba", "Alicante"],
    countries: [
      { name: "España", code: "ES" }, { name: "México", code: "MX" }, { name: "Argentina", code: "AR" },
      { name: "Colombia", code: "CO" }, { name: "Chile", code: "CL" }, { name: "Perú", code: "PE" },
    ],
    domains: ["ejemplo.es", "demo.es", "test.es", "correo.es", "mock.es"],
    companies: ["Construcciones", "Distribuciones", "Alimentación", "Logística", "Tecnología", "Inversiones", "Industrias", "Servicios", "Comercial", "Editorial"],
    companySuffixes: ["S.A.", "S.L.", "S.R.L.", "e Hijos", "Hnos.", "y Asociados"],
    catchPhrases: ["Soluciones a medida", "Calidad y tradición", "Vanguardia e innovación", "Servicio integral", "Compromiso y cercanía", "Excelencia operativa", "Experiencia y confianza"],
    bs: ["optimizar procesos verticales", "escalar plataformas digitales", "impulsar sinergias comerciales", "transformar experiencias de cliente", "maximizar el valor añadido", "acelerar la transformación digital"],
    industries: ["Construcción", "Alimentación", "Tecnología", "Moda", "Turismo", "Energía", "Sanidad", "Educación"],
    products: ["Mochila", "Auriculares", "Lámpara", "Botella", "Cuaderno", "Taza", "Cargador", "Teclado", "Ratón", "Altavoz"],
    productCategories: ["Electrónica", "Hogar", "Cocina", "Moda", "Deporte", "Libros"],
    brands: ["Solar", "Iberia", "Andina", "Celta", "Mediterránea", "Atlántica"],
    colors: ["Negro", "Blanco", "Rojo", "Azul", "Verde", "Marrón", "Beige", "Gris"],
    materials: ["Algodón", "Cuero", "Madera", "Metal", "Plástico", "Cerámica"],
    merchants: ["El Corte Inglés", "Mercadona", "Carrefour", "Zara", "Iberia", "Vodafone"],
    txCategories: ["supermercado", "restaurante", "transporte", "ocio", "suscripción", "combustible"],
    txCurrencies: ["EUR", "USD", "MXN", "ARS"],
    timezones: ["Europe/Madrid", "America/Mexico_City", "America/Buenos_Aires"],
    loremWords: ["casa", "perro", "gato", "libro", "mesa", "silla", "agua", "fuego", "tierra", "aire", "sol", "luna", "estrella", "flor", "árbol", "río", "mar", "ciudad", "pueblo", "camino", "puente", "ventana", "puerta", "llave", "amigo", "familia", "niño", "mujer", "hombre", "trabajo", "escuela", "comida", "bebida", "música", "tiempo", "dinero", "camino", "coche", "tren", "avión", "barco", "noche", "día", "semana", "mes", "año", "historia", "palabra", "idea", "color", "sonrisa"],
    cardCountries: ["ES", "MX", "AR", "CO"],
  },
  fr: {
    firstNames: ["Jean", "Marie", "Pierre", "Anne", "Philippe", "Isabelle", "Nicolas", "Sylvie", "Michel", "Françoise", "Alain", "Monique", "Jacques", "Catherine", "Bernard", "Nathalie", "Christophe", "Valérie", "Laurent", "Christine"],
    lastNames: ["Martin", "Bernard", "Dubois", "Thomas", "Robert", "Richard", "Petit", "Durand", "Leroy", "Moreau", "Simon", "Laurent", "Lefebvre", "Michel", "Roux", "David", "Bertrand", "Morel", "Fournier", "Girard"],
    streets: ["Rue de la Paix", "Avenue des Champs", "Boulevard Saint-Michel", "Rue du Château", "Rue de l'Église", "Rue du Marché", "Avenue de la République", "Rue du Faubourg", "Place de la Mairie", "Rue Nationale"],
    cities: ["Paris", "Lyon", "Marseille", "Toulouse", "Nice", "Nantes", "Strasbourg", "Montpellier", "Bordeaux", "Lille", "Rennes", "Reims", "Le Havre", "Saint-Étienne", "Toulon"],
    countries: [
      { name: "France", code: "FR" }, { name: "Belgique", code: "BE" }, { name: "Suisse", code: "CH" },
      { name: "Canada", code: "CA" }, { name: "Luxembourg", code: "LU" },
    ],
    domains: ["exemple.fr", "demo.fr", "test.fr", "courrier.fr", "mock.fr"],
    companies: ["Maison", "Atelier", "Boutique", "Société", "Compagnie", "Établissements", "Galeries", "Manufacture"],
    companySuffixes: ["S.A.", "S.A.R.L.", "S.A.S.", "& Fils", "Frères", "et Cie"],
    catchPhrases: ["Savoir-faire reconnu", "Excellence française", "Innovation constante", "Qualité supérieure", "Service personnalisé"],
    bs: ["optimiser les synergies verticales", "digitaliser les processus métiers", "accompagner la transformation", "déployer des solutions agiles"],
    industries: ["Luxe", "Agroalimentaire", "Mode", "Énergie", "Transport", "Santé"],
    products: ["Sac à dos", "Casque audio", "Lampe", "Bouteille", "Carnet", "Tasse", "Chargeur", "Clavier", "Souris", "Enceinte"],
    productCategories: ["Électronique", "Maison", "Cuisine", "Mode", "Sport", "Livres"],
    brands: ["Lumière", "Côte d'Azur", "Vendôme", "Rivage", "Atelier"],
    colors: ["Noir", "Blanc", "Rouge", "Bleu", "Vert", "Marron", "Beige", "Gris"],
    materials: ["Coton", "Cuir", "Bois", "Métal", "Plastique", "Céramique"],
    merchants: ["Carrefour", "Leclerc", "Sephora", "FNAC", "SNCF", "Air France"],
    txCategories: ["supermarché", "restaurant", "transport", "loisirs", "abonnement", "carburant"],
    txCurrencies: ["EUR", "CHF", "CAD"],
    timezones: ["Europe/Paris", "Europe/Brussels", "Europe/Zurich"],
    loremWords: ["maison", "chien", "chat", "livre", "table", "chaise", "eau", "feu", "terre", "air", "soleil", "lune", "étoile", "fleur", "arbre", "rivière", "mer", "ville", "village", "chemin", "pont", "fenêtre", "porte", "clé", "ami", "famille", "enfant", "femme", "homme", "travail", "école", "nourriture", "boisson", "musique", "temps", "argent", "voiture", "train", "avion", "bateau", "nuit", "jour", "semaine", "mois", "année", "histoire", "mot", "idée", "couleur", "sourire"],
    cardCountries: ["FR", "BE", "CH", "CA"],
  },
  de: {
    firstNames: ["Hans", "Anna", "Peter", "Maria", "Wolfgang", "Eva", "Klaus", "Helga", "Manfred", "Ingrid", "Jürgen", "Renate", "Heinz", "Brigitte", "Werner", "Monika", "Dieter", "Erika", "Horst", "Gisela"],
    lastNames: ["Müller", "Schmidt", "Schneider", "Fischer", "Weber", "Meyer", "Wagner", "Becker", "Schulz", "Hoffmann", "Schäfer", "Koch", "Klein", "Wolf", "Schröder", "Neumann", "Schwarz", "Zimmermann", "Braun", "Krüger"],
    streets: ["Hauptstraße", "Schulstraße", "Bahnhofstraße", "Gartenstraße", "Kirchgasse", "Lindenallee", "Dorfplatz", "Bergstraße", "Waldweg", "Mühlenweg"],
    cities: ["Berlin", "Hamburg", "München", "Köln", "Frankfurt", "Stuttgart", "Düsseldorf", "Leipzig", "Dortmund", "Bremen", "Hannover", "Nürnberg", "Dresden", "Heidelberg", "Freiburg"],
    countries: [
      { name: "Deutschland", code: "DE" }, { name: "Österreich", code: "AT" }, { name: "Schweiz", code: "CH" },
    ],
    domains: ["beispiel.de", "demo.de", "test.de", "mail.de", "mock.de"],
    companies: ["Müller", "Schmidt", "Klein", "Groß", "Edel", "Berg", "Tal", "Stein", "Holz"],
    companySuffixes: ["GmbH", "AG", "KG", "OHG", "e.K.", "& Söhne", "& Partner"],
    catchPhrases: ["Qualität und Zuverlässigkeit", "Innovation aus Tradition", "Kompetenz und Erfahrung", "Nachhaltige Lösungen"],
    bs: ["Prozesse verschlanken", "Wachstum beschleunigen", "digitale Transformation gestalten", "Effizienz steigern"],
    industries: ["Automobil", "Maschinenbau", "Chemie", "Finanzen", "Logistik", "IT"],
    products: ["Rucksack", "Kopfhörer", "Lampe", "Flasche", "Notizbuch", "Tasse", "Ladegerät", "Tastatur", "Maus", "Lautsprecher"],
    productCategories: ["Elektronik", "Haushalt", "Küche", "Mode", "Sport", "Bücher"],
    brands: ["Nordstern", "Alpenland", "Rheingold", "Schwarzwald", "Bavaria"],
    colors: ["Schwarz", "Weiß", "Rot", "Blau", "Grün", "Braun", "Beige", "Grau"],
    materials: ["Baumwolle", "Leder", "Holz", "Metall", "Kunststoff", "Keramik"],
    merchants: ["Lidl", "Aldi", "MediaMarkt", "Saturn", "Deutsche Bahn", "Lufthansa"],
    txCategories: ["supermarkt", "restaurant", "transport", "freizeit", "abonnement", "kraftstoff"],
    txCurrencies: ["EUR", "CHF"],
    timezones: ["Europe/Berlin", "Europe/Vienna", "Europe/Zurich"],
    loremWords: ["haus", "hund", "katze", "buch", "tisch", "stuhl", "wasser", "feuer", "erde", "luft", "sonne", "mond", "stern", "blume", "baum", "fluss", "meer", "stadt", "dorf", "weg", "brücke", "fenster", "tür", "schlüssel", "freund", "familie", "kind", "frau", "mann", "arbeit", "schule", "essen", "trinken", "musik", "zeit", "geld", "auto", "zug", "flugzeug", "schiff", "nacht", "tag", "woche", "monat", "jahr", "geschichte", "wort", "idee", "farbe", "lächeln"],
    cardCountries: ["DE", "AT", "CH"],
  },
  it: {
    firstNames: ["Giuseppe", "Maria", "Giovanni", "Anna", "Antonio", "Rosa", "Mario", "Angela", "Francesco", "Giovanna", "Luigi", "Teresa", "Pietro", "Carmela", "Carlo", "Concetta", "Salvatore", "Caterina", "Vincenzo", "Antonietta"],
    lastNames: ["Rossi", "Russo", "Ferrari", "Esposito", "Bianchi", "Romano", "Colombo", "Ricci", "Marino", "Greco", "Bruno", "Gallo", "Conti", "De Luca", "Costa", "Giordano", "Mancini", "Rizzo", "Lombardi", "Moretti"],
    streets: ["Via Roma", "Via Garibaldi", "Corso Italia", "Via Vittorio Emanuele", "Via Cavour", "Via Marconi", "Piazza Duomo", "Via dei Mille", "Via Verdi", "Via San Marco"],
    cities: ["Roma", "Milano", "Napoli", "Torino", "Palermo", "Genova", "Bologna", "Firenze", "Bari", "Catania", "Venezia", "Verona", "Padova", "Brescia", "Parma"],
    countries: [
      { name: "Italia", code: "IT" }, { name: "San Marino", code: "SM" }, { name: "Svizzera", code: "CH" },
    ],
    domains: ["esempio.it", "demo.it", "test.it", "posta.it", "mock.it"],
    companies: ["Casa", "Officina", "Bottega", "Società", "Compagnia", "Laboratorio", "Falegnameria", "Tessitura"],
    companySuffixes: ["S.r.l.", "S.p.A.", "S.n.c.", "& Figli", "Fratelli", "e Associati"],
    catchPhrases: ["Eccellenza italiana", "Tradizione e innovazione", "Qualità artigianale", "Stile senza tempo"],
    bs: ["ottimizzare i processi", "accelerare la crescita", "valorizzare il made in Italy", "trasformare il business"],
    industries: ["Moda", "Alimentare", "Meccanica", "Design", "Turismo", "Arredamento"],
    products: ["Zaino", "Cuffie", "Lampada", "Borraccia", "Quaderno", "Tazza", "Caricatore", "Tastiera", "Mouse", "Altoparlante"],
    productCategories: ["Elettronica", "Casa", "Cucina", "Moda", "Sport", "Libri"],
    brands: ["Lago", "Monte", "Costa", "Riviera", "Vetta"],
    colors: ["Nero", "Bianco", "Rosso", "Blu", "Verde", "Marrone", "Beige", "Grigio"],
    materials: ["Cotone", "Pelle", "Legno", "Metallo", "Plastica", "Ceramica"],
    merchants: ["Esselunga", "Coop", "MediaWorld", "Trenitalia", "Alitalia", "TIM"],
    txCategories: ["supermercato", "ristorante", "trasporti", "tempo libero", "abbonamento", "carburante"],
    txCurrencies: ["EUR", "CHF"],
    timezones: ["Europe/Rome", "Europe/Zurich"],
    loremWords: ["casa", "cane", "gatto", "libro", "tavolo", "sedia", "acqua", "fuoco", "terra", "aria", "sole", "luna", "stella", "fiore", "albero", "fiume", "mare", "città", "paese", "strada", "ponte", "finestra", "porta", "chiave", "amico", "famiglia", "bambino", "donna", "uomo", "lavoro", "scuola", "cibo", "bevanda", "musica", "tempo", "denaro", "macchina", "treno", "aereo", "nave", "notte", "giorno", "settimana", "mese", "anno", "storia", "parola", "idea", "colore", "sorriso"],
    cardCountries: ["IT", "SM", "CH"],
  },
  ja: {
    firstNames: ["Taro", "Hanako", "Ichiro", "Yoko", "Jiro", "Sakura", "Saburo", "Yuki", "Shiro", "Hana", "Kenji", "Aiko", "Hiroshi", "Keiko", "Takeshi", "Emiko", "Akira", "Naomi", "Yuji", "Misaki"],
    lastNames: ["Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito", "Yamamoto", "Nakamura", "Kobayashi", "Kato", "Yoshida", "Yamada", "Sasaki", "Yamaguchi", "Matsumoto", "Inoue", "Kimura", "Hayashi", "Shimizu", "Mori"],
    streets: ["Sakura-dori", "Ginza", "Meiji-dori", "Omotesando", "Yasukuni-dori", "Roppongi", "Aoyama", "Shibuya", "Shinjuku", "Marunouchi"],
    cities: ["Tokyo", "Osaka", "Kyoto", "Yokohama", "Nagoya", "Sapporo", "Kobe", "Fukuoka", "Hiroshima", "Sendai", "Nara", "Niigata", "Hamamatsu", "Okinawa", "Kawasaki"],
    countries: [
      { name: "Japan", code: "JP" }, { name: "United States", code: "US" }, { name: "Brazil", code: "BR" },
    ],
    domains: ["example.jp", "demo.jp", "test.jp", "mail.jp", "mock.jp"],
    companies: ["Yamato", "Sakura", "Hikari", "Kumo", "Tsuki", "Hoshi", "Kaze", "Yama", "Kawa"],
    companySuffixes: ["株式会社", "有限会社", "合同会社", "Inc.", "Corp."],
    catchPhrases: ["品質第一", "顧客重視", "革新と伝統", "信頼のサービス"],
    bs: ["プロセスを最適化", "成長を加速", "デジタル変革を推進", "効率を最大化"],
    industries: ["製造業", "IT", "金融", "小売", "自動車", "飲食"],
    products: ["バックパック", "ヘッドホン", "ランプ", "ボトル", "ノート", "マグカップ", "充電器", "キーボード", "マウス", "スピーカー"],
    productCategories: ["電子機器", "家庭", "キッチン", "ファッション", "スポーツ", "書籍"],
    brands: ["Hikari", "Yamato", "Sakura", "Tsuki", "Kaze"],
    colors: ["黒", "白", "赤", "青", "緑", "茶", "ベージュ", "グレー"],
    materials: ["綿", "革", "木", "金属", "プラスチック", "陶器"],
    merchants: ["Amazon", "7-Eleven", "Lawson", "FamilyMart", "JR East", "ANA"],
    txCategories: ["食料品", "レストラン", "交通", "娯楽", "サブスクリプション", "燃料"],
    txCurrencies: ["JPY", "USD"],
    timezones: ["Asia/Tokyo"],
    loremWords: ["いえ", "いぬ", "ねこ", "ほん", "つくえ", "いす", "みず", "ひ", "つち", "くうき", "たいよう", "つき", "ほし", "はな", "き", "かわ", "うみ", "まち", "むら", "みち", "はし", "まど", "と", "かぎ", "ともだち", "かぞく", "こども", "おんな", "おとこ", "しごと", "がっこう", "たべもの", "のみもの", "おんがく", "じかん", "おかね", "くるま", "でんしゃ", "ひこうき", "ふね", "よる", "ひ", "しゅう", "つき", "とし", "れきし", "ことば", "アイデア", "いろ", "えがお"],
    cardCountries: ["JP", "US", "BR"],
  },
  pt_BR: {
    firstNames: ["João", "Maria", "José", "Ana", "Antonio", "Francisca", "Francisco", "Antônia", "Carlos", "Adriana", "Paulo", "Juliana", "Pedro", "Márcia", "Lucas", "Fernanda", "Luiz", "Patrícia", "Marcos", "Aline"],
    lastNames: ["Silva", "Santos", "Oliveira", "Souza", "Rodrigues", "Ferreira", "Alves", "Pereira", "Lima", "Gomes", "Costa", "Ribeiro", "Martins", "Carvalho", "Araújo", "Melo", "Barbosa", "Rocha", "Dias", "Nunes"],
    streets: ["Rua das Flores", "Avenida Brasil", "Rua Principal", "Avenida Paulista", "Rua do Comércio", "Avenida Rio Branco", "Rua São Paulo", "Avenida Santos Dumont", "Rua XV de Novembro", "Rua da Praia"],
    cities: ["São Paulo", "Rio de Janeiro", "Brasília", "Salvador", "Fortaleza", "Belo Horizonte", "Manaus", "Curitiba", "Recife", "Porto Alegre", "Belém", "Goiânia", "Florianópolis", "Vitória", "Natal"],
    countries: [
      { name: "Brasil", code: "BR" }, { name: "Portugal", code: "PT" }, { name: "Angola", code: "AO" },
    ],
    domains: ["exemplo.com.br", "demo.com.br", "teste.com.br", "email.com.br", "mock.com.br"],
    companies: ["Viana", "Mendes", "Oliveira", "Souza", "Almeida", "Barros", "Cardoso", "Castro"],
    companySuffixes: ["Ltda", "S.A.", "EIRELI", "ME", "& Filhos", "Irmãos"],
    catchPhrases: ["Qualidade e confiança", "Inovação constante", "Tradição e modernidade", "Compromisso com o cliente"],
    bs: ["otimizar processos", "acelerar resultados", "transformar digitalmente", "maximizar eficiência"],
    industries: ["Agronegócio", "Tecnologia", "Moda", "Alimentos", "Construção", "Educação"],
    products: ["Mochila", "Fone de Ouvido", "Luminária", "Garrafa", "Caderno", "Caneca", "Carregador", "Teclado", "Mouse", "Caixa de Som"],
    productCategories: ["Eletrônicos", "Casa", "Cozinha", "Moda", "Esporte", "Livros"],
    brands: ["Tropical", "Aurora", "Selva", "Praia", "Sertão"],
    colors: ["Preto", "Branco", "Vermelho", "Azul", "Verde", "Marrom", "Bege", "Cinza"],
    materials: ["Algodão", "Couro", "Madeira", "Metal", "Plástico", "Cerâmica"],
    merchants: ["Magazine Luiza", "Casas Bahia", "Renner", "C&A", "iFood", "Uber"],
    txCategories: ["supermercado", "restaurante", "transporte", "lazer", "assinatura", "combustível"],
    txCurrencies: ["BRL", "EUR"],
    timezones: ["America/Sao_Paulo", "America/Rio_Branco", "Europe/Lisbon"],
    loremWords: ["casa", "cachorro", "gato", "livro", "mesa", "cadeira", "água", "fogo", "terra", "ar", "sol", "lua", "estrela", "flor", "árvore", "rio", "mar", "cidade", "vila", "caminho", "ponte", "janela", "porta", "chave", "amigo", "família", "criança", "mulher", "homem", "trabalho", "escola", "comida", "bebida", "música", "tempo", "dinheiro", "carro", "trem", "avião", "navio", "noite", "dia", "semana", "mês", "ano", "história", "palavra", "ideia", "cor", "sorriso"],
    cardCountries: ["BR", "PT", "AO"],
  },
};

// Card brands — same across locales but chosen via a per-locale mapping so the
// pick remains deterministic per (seed, locale).
const CARD_BRANDS = [
  { name: "Visa", prefix: "4", length: 16 },
  { name: "Mastercard", prefix: "5", length: 16 },
  { name: "Amex", prefix: "37", length: 15 },
] as const;

// ---------------------------------------------------------------------------
// Per-type default field sets. Field selection (`?fields=a,b`) projects to
// these (or a subset) and unknown keys are ignored.
// ---------------------------------------------------------------------------

const DEFAULT_FIELDS: Record<string, string[]> = {
  user: ["id", "uuid", "firstName", "lastName", "fullName", "email", "phone", "avatar", "username", "password", "age", "gender", "ip", "macAddress", "userAgent"],
  address: ["id", "street", "street2", "city", "state", "zip", "country", "countryCode", "lat", "lng", "timezone"],
  card: ["id", "type", "number", "cvv", "expMonth", "expYear", "holder", "brand", "country"],
  transaction: ["id", "amount", "currency", "date", "description", "merchant", "category", "status", "type"],
  company: ["id", "name", "suffix", "catchPhrase", "bs", "ein", "industry", "employees", "revenue", "website"],
  product: ["id", "name", "sku", "price", "currency", "category", "brand", "color", "material", "inStock"],
  lorem: ["id", "words", "sentences", "paragraph"],
};

const TYPES = Object.keys(DEFAULT_FIELDS) as (keyof typeof DEFAULT_FIELDS)[];

// ---------------------------------------------------------------------------
// Generic helpers shared by all generators.
// ---------------------------------------------------------------------------

const HEX = "0123456789abcdef";
const NUM = "0123456789";

function randomString(rng: Rng, alphabet: string, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) s += alphabet[Math.floor(rng() * alphabet.length)];
  return s;
}

function randomDigits(rng: Rng, len: number): string {
  return randomString(rng, NUM, len);
}

function luhnCheck(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function luhnChecksum(digits: string): number {
  let sum = 0;
  let alt = true;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return (10 - (sum % 10)) % 10;
}

function uuidV4(rng: Rng): string {
  const h = () => randomString(rng, HEX, 8);
  const part = (n: number) => randomString(rng, HEX, n);
  // 8-4-4-4-12. Version 4 (random), variant 8/9/a/b.
  return `${h()}-${part(4)}-4${part(3)}-${"89ab"[Math.floor(rng() * 4)]}${part(3)}-${part(12)}`;
}

function ipV4(rng: Rng): string {
  return `${pickInt(rng, 1, 223)}.${pickInt(rng, 0, 255)}.${pickInt(rng, 0, 255)}.${pickInt(rng, 1, 254)}`;
}

function macAddress(rng: Rng): string {
  let s = "";
  for (let i = 0; i < 6; i++) {
    if (i) s += ":";
    s += randomString(rng, HEX, 2);
  }
  return s;
}

function zipLike(rng: Rng, country: string): string {
  if (country === "US") return randomDigits(rng, 5);
  if (country === "BR") return randomDigits(rng, 5) + "-" + randomDigits(rng, 3);
  if (country === "MX" || country === "ES" || country === "IT" || country === "FR" || country === "DE") return randomDigits(rng, 5);
  if (country === "JP") return randomDigits(rng, 3) + "-" + randomDigits(rng, 4);
  return randomDigits(rng, 5);
}

function phoneLike(rng: Rng, country: string): string {
  const cc: Record<string, string> = {
    US: "+1", GB: "+44", CA: "+1", AU: "+61", IE: "+353", NZ: "+64",
    ES: "+34", MX: "+52", AR: "+54", CO: "+57", CL: "+56", PE: "+51",
    FR: "+33", BE: "+32", CH: "+41", LU: "+352",
    DE: "+49", AT: "+43",
    IT: "+39", SM: "+378",
    JP: "+81",
    BR: "+55", PT: "+351", AO: "+244",
  };
  const prefix = cc[country] ?? "+1";
  return `${prefix} ${randomDigits(rng, 3)} ${randomDigits(rng, 3)} ${randomDigits(rng, 4)}`;
}

function avatarUrl(rng: Rng, seed: string): string {
  return `https://i.pravatar.cc/150?u=${encodeURIComponent(seed + "-" + randomDigits(rng, 6))}`;
}

function userAgent(rng: Rng): string {
  const browsers = [
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${pickInt(rng, 100, 130)}.0.0.0 Safari/537.36`,
    `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${pickInt(rng, 15, 17)}.0 Safari/605.1.15`,
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${pickInt(rng, 100, 130)}.0.0.0 Safari/537.36`,
  ];
  return pick(rng, browsers);
}

function password(rng: Rng): string {
  const lower = "abcdefghijklmnopqrstuvwxyz";
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const digits = "0123456789";
  const sym = "!@#$%^&*";
  const all = lower + upper + digits + sym;
  let out = "";
  // guarantee one of each class
  out += pick(rng, lower.split(""));
  out += pick(rng, upper.split(""));
  out += pick(rng, digits.split(""));
  out += pick(rng, sym.split(""));
  const extra = pickInt(rng, 8, 12);
  for (let i = 0; i < extra; i++) out += pick(rng, all.split(""));
  // shuffle (Fisher-Yates) using rng
  const arr = out.split("");
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr.join("");
}

function skewer(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function pad(n: number, w: number): string {
  return String(n).padStart(w, "0");
}

// State names for en — minimal list to keep size down.
const US_STATES = ["CA", "NY", "TX", "FL", "IL", "PA", "OH", "GA", "NC", "MI", "WA", "AZ", "MA", "VA", "NJ"];
const BR_STATES = ["SP", "RJ", "MG", "BA", "RS", "PR", "PE", "CE", "SC", "GO"];
const DE_STATES = ["BY", "BE", "NW", "BW", "HE", "HH", "NI", "RP", "SL", "SH"];
const IT_STATES = ["MI", "RM", "NA", "TO", "FI", "BO", "VE", "GE", "PA"];
const FR_REGIONS = ["IDF", "PAC", "OCC", "NAQ", "BRE", "HDF", "GES", "NOR"];
const ES_REGIONS = ["MD", "CT", "AN", "PV", "VC", "GA", "CL", "AR"];
const JP_PREFECTURES = ["13", "27", "23", "12", "14", "01", "40", "28", "26"];

// ---------------------------------------------------------------------------
// Generators — one per type. Each consumes the shared rng and produces a
// fully populated object; field projection happens later.
// ---------------------------------------------------------------------------

interface GenCtx {
  rng: Rng;
  pool: LocalePools;
  locale: Locale;
  idCounter: number;
}

function genUser(ctx: GenCtx): Record<string, unknown> {
  const { rng, pool, locale } = ctx;
  const first = pick(rng, pool.firstNames);
  const last = pick(rng, pool.lastNames);
  const full = `${first} ${last}`;
  const country = pick(rng, pool.cardCountries);
  const username = `${skewer(first)}.${skewer(last)}${pickInt(rng, 1, 999)}`;
  const domain = pick(rng, pool.domains);
  const email = `${skewer(first)}.${skewer(last)}${pickInt(rng, 1, 99)}@${domain}`;
  return {
    id: ++ctx.idCounter,
    uuid: uuidV4(rng),
    firstName: first,
    lastName: last,
    fullName: full,
    email,
    phone: phoneLike(rng, country),
    avatar: avatarUrl(rng, username),
    username,
    password: password(rng),
    age: pickInt(rng, 18, 80),
    gender: chance(rng, 0.5) ? "male" : "female",
    ip: ipV4(rng),
    macAddress: macAddress(rng),
    userAgent: userAgent(rng),
  };
}

function genAddress(ctx: GenCtx): Record<string, unknown> {
  const { rng, pool, locale } = ctx;
  const streetNum = randomDigits(rng, 3);
  const street = pick(rng, pool.streets);
  const city = pick(rng, pool.cities);
  const country = pick(rng, pool.countries);
  let state = "";
  if (country.code === "US") state = pick(rng, US_STATES);
  else if (country.code === "BR") state = pick(rng, BR_STATES);
  else if (country.code === "DE") state = pick(rng, DE_STATES);
  else if (country.code === "IT") state = pick(rng, IT_STATES);
  else if (country.code === "FR") state = pick(rng, FR_REGIONS);
  else if (country.code === "ES") state = pick(rng, ES_REGIONS);
  else if (country.code === "JP") state = pick(rng, JP_PREFECTURES);
  return {
    id: ++ctx.idCounter,
    street: `${streetNum} ${street}`,
    street2: chance(rng, 0.2) ? `Apt ${pickInt(rng, 1, 200)}` : "",
    city,
    state,
    zip: zipLike(rng, country.code),
    country: country.name,
    countryCode: country.code,
    // fixed ranges — no real geocoding, just plausible numbers
    lat: Math.round((pickInt(rng, -9000, 9000) / 100) * 1000000) / 1000000,
    lng: Math.round((pickInt(rng, -18000, 18000) / 100) * 1000000) / 1000000,
    timezone: pick(rng, pool.timezones),
  };
  void locale;
}

function genCard(ctx: GenCtx): Record<string, unknown> {
  const { rng, pool } = ctx;
  const brand = pick(rng, CARD_BRANDS);
  const holder = `${pick(rng, pool.firstNames)} ${pick(rng, pool.lastNames)}`;
  const country = pick(rng, pool.cardCountries);
  // Build a number with a valid Luhn checksum so it passes naive validators.
  const bodyLen = brand.length - 1; // last digit is the check digit
  let body = brand.prefix;
  for (let i = body.length; i < bodyLen; i++) body += pick(rng, NUM.split(""));
  const check = luhnChecksum(body);
  const number = body + String(check);
  const expMonth = pickInt(rng, 1, 12);
  const expYear = pickInt(rng, new Date().getUTCFullYear(), new Date().getUTCFullYear() + 8);
  const cvvLen = brand.name === "Amex" ? 4 : 3;
  return {
    id: ++ctx.idCounter,
    type: "credit",
    number,
    cvv: randomDigits(rng, cvvLen),
    expMonth,
    expYear,
    holder,
    brand: brand.name,
    country,
  };
}

function genTransaction(ctx: GenCtx): Record<string, unknown> {
  const { rng, pool } = ctx;
  const amount = Math.round(pickInt(rng, 100, 999999) / 100 * 100) / 100;
  const status = pick(rng, ["completed", "pending", "failed", "refunded"]);
  const type = pick(rng, ["debit", "credit", "transfer", "payment"]);
  const category = pick(rng, pool.txCategories);
  const merchant = pick(rng, pool.merchants);
  const currency = pick(rng, pool.txCurrencies);
  // Date in the last 365 days — deterministic via PRNG.
  const now = Date.now();
  const ts = now - pickInt(rng, 0, 365 * 24 * 60 * 60 * 1000);
  const description = `${type === "credit" ? "Refund" : "Purchase"} at ${merchant}`;
  return {
    id: ++ctx.idCounter,
    amount,
    currency,
    date: new Date(ts).toISOString(),
    description,
    merchant,
    category,
    status,
    type,
  };
}

function genCompany(ctx: GenCtx): Record<string, unknown> {
  const { rng, pool } = ctx;
  const name = `${pick(rng, pool.companies)} ${pick(rng, pool.companies)}`;
  const suffix = pick(rng, pool.companySuffixes);
  const website = `${skewer(name)}.com`;
  return {
    id: ++ctx.idCounter,
    name,
    suffix,
    catchPhrase: pick(rng, pool.catchPhrases),
    bs: `${pick(rng, pool.bs)}, ${pick(rng, pool.bs)}`,
    ein: `${randomDigits(rng, 2)}-${randomDigits(rng, 7)}`,
    industry: pick(rng, pool.industries),
    employees: pickInt(rng, 1, 100000),
    revenue: pickInt(rng, 100000, 5000000000),
    website,
  };
}

function genProduct(ctx: GenCtx): Record<string, unknown> {
  const { rng, pool } = ctx;
  const name = pick(rng, pool.products);
  const brand = pick(rng, pool.brands);
  const category = pick(rng, pool.productCategories);
  const price = Math.round(pickInt(rng, 199, 99999) / 100 * 100) / 100;
  const currency = "USD";
  const sku = `${brand.slice(0, 3).toUpperCase()}-${randomDigits(rng, 6)}`;
  return {
    id: ++ctx.idCounter,
    name: `${brand} ${name}`,
    sku,
    price,
    currency,
    category,
    brand,
    color: pick(rng, pool.colors),
    material: pick(rng, pool.materials),
    inStock: chance(rng, 0.85),
  };
}

function genLorem(ctx: GenCtx): Record<string, unknown> {
  const { rng, pool } = ctx;
  const wordCount = pickInt(rng, 4, 8);
  const sentCount = pickInt(rng, 3, 6);
  const paraSentCount = pickInt(rng, 5, 8);
  const words = (n: number) =>
    Array.from({ length: n }, () => pick(rng, pool.loremWords)).join(" ");
  const sentence = () => {
    const w = words(pickInt(rng, 6, 12));
    return w.charAt(0).toUpperCase() + w.slice(1) + ".";
  };
  const sentences = Array.from({ length: sentCount }, () => sentence()).join(" ");
  const paragraph = Array.from({ length: paraSentCount }, () => sentence()).join(" ");
  return {
    id: ++ctx.idCounter,
    words: words(wordCount),
    sentences,
    paragraph,
  };
}

const GENERATORS: Record<string, (ctx: GenCtx) => Record<string, unknown>> = {
  user: genUser,
  address: genAddress,
  card: genCard,
  transaction: genTransaction,
  company: genCompany,
  product: genProduct,
  lorem: genLorem,
};

// ---------------------------------------------------------------------------
// Field projection — keep only requested keys, preserving declaration order.
// ---------------------------------------------------------------------------

function projectFields<T extends Record<string, unknown>>(
  obj: T,
  fields: string[],
): Partial<T> {
  const out: Partial<T> = {};
  for (const f of fields) {
    if (f in obj) out[f as keyof T] = obj[f as keyof T];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Route.
// ---------------------------------------------------------------------------

export const fakeRoute = new Hono<{ Bindings: Env }>();

// Metadata endpoint — exposed under the route so callers can discover supported
// types and locales without needing separate docs.
fakeRoute.get("/types", (c) =>
  withCors(json({ ok: true, types: TYPES, locales: LOCALES })),
);

fakeRoute.get("/", async (c) => {
  const typeRaw = (c.req.query("type") ?? "user").toString();
  const localeRaw = (c.req.query("locale") ?? "en").toString();
  const countRaw = (c.req.query("count") ?? "10").toString();
  const seedRaw = (c.req.query("seed") ?? Math.floor(Math.random() * 2 ** 32).toString()).toString();
  const fieldsRaw = (c.req.query("fields") ?? "").toString();

  if (!TYPES.includes(typeRaw as (typeof TYPES)[number])) {
    return withCors(err("invalid_type", 400, { type: typeRaw, allowed: TYPES }));
  }
  if (!(LOCALES as readonly string[]).includes(localeRaw)) {
    return withCors(err("invalid_locale", 400, { locale: localeRaw, allowed: LOCALES }));
  }

  const count = Math.min(Math.max(parseInt(countRaw, 10) || 10, 1), 500);
  const locale = localeRaw as Locale;
  const pool = POOLS[locale];
  const seed = seedFromParam(seedRaw);
  const rng = mulberry32(seed);

  // Field selection — either user-supplied or per-type default.
  let fields: string[];
  let fieldsParam: string[] | null;
  if (fieldsRaw.trim()) {
    fieldsParam = fieldsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    // Restrict to known keys for this type; drop unknown silently.
    const known = new Set(DEFAULT_FIELDS[typeRaw]);
    fields = fieldsParam.filter((f) => known.has(f));
    if (fields.length === 0) {
      return withCors(err("no_valid_fields", 400, { provided: fieldsParam, allowed: DEFAULT_FIELDS[typeRaw] }));
    }
  } else {
    fieldsParam = null;
    fields = DEFAULT_FIELDS[typeRaw];
  }

  const cacheKey = `${typeRaw}:${count}:${seed}:${locale}:${fieldsParam ? fieldsParam.join(",") : "default"}`;

  return withCors(
    await withCache(
      c,
      "fake",
      { key: cacheKey, ttl: 3600 },
      async () => {
        const generator = GENERATORS[typeRaw];
        const ctx: GenCtx = { rng, pool, locale, idCounter: 0 };
        const data: Record<string, unknown>[] = [];
        for (let i = 0; i < count; i++) {
          const raw = generator(ctx);
          data.push(projectFields(raw, fields));
        }
        return json({
          ok: true,
          type: typeRaw,
          count,
          seed: seedRaw,
          locale,
          data,
          fields: fieldsParam,
        });
      },
    ),
  );
});

export default fakeRoute;