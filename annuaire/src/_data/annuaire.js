/**
 * Couche de données du site : lit les fiches JSON sur le disque et en dérive
 * tout ce dont les gabarits ont besoin (catégories peuplées, villes, statistiques,
 * table des retraits pour le .htaccess).
 *
 * Les fiches retirées ne sont jamais transmises aux pages publiques : elles ne
 * servent qu'à produire les règles de redirection et le tableau de bord privé.
 */

import { lireFiches, urlFiche, ETATS } from "../../outils/lib/fiches.mjs";
import { categories as taxonomie, categorieParSlug } from "../../outils/lib/categories.mjs";
import { lireJournal } from "../../outils/lib/journal.mjs";

/** Taille d'une page de liste. Au-delà, la liste est découpée en /page-2/, /page-3/… */
const PAR_PAGE = 48;

/**
 * Découpe une liste de fiches en pages numérotées.
 * La première page garde l'URL canonique de la rubrique ; les suivantes
 * portent un suffixe et sont liées entre elles par prev/next.
 */
function paginer(fiches, urlBase, contexte) {
  const total = Math.max(1, Math.ceil(fiches.length / PAR_PAGE));
  return Array.from({ length: total }, (_, i) => ({
    ...contexte,
    fiches: fiches.slice(i * PAR_PAGE, (i + 1) * PAR_PAGE),
    numero: i + 1,
    total,
    url: i === 0 ? urlBase : `${urlBase}page-${i + 1}/`,
    urlBase,
    precedente: i === 0 ? null : i === 1 ? urlBase : `${urlBase}page-${i}/`,
    suivante: i + 1 < total ? `${urlBase}page-${i + 2}/` : null,
  }));
}

/** Sous-types Google (« Restaurant chinois », « Pizzeria ») présents dans une liste, les plus fréquents d'abord. */
function compterSousTypes(fiches) {
  const compte = new Map();
  for (const f of fiches) {
    const libelle = (f.categorie_gmb || "").trim();
    if (!libelle) continue;
    compte.set(libelle, (compte.get(libelle) || 0) + 1);
  }
  return [...compte.entries()]
    .map(([libelle, nombre]) => ({ libelle, nombre }))
    .sort((a, b) => b.nombre - a.nombre || a.libelle.localeCompare(b.libelle, "fr"));
}

/** Les mieux notées d'une liste (au moins 10 avis, note décroissante). */
function mieuxNotees(fiches, n = 3) {
  return fiches
    .filter((f) => f.note && (f.avis || 0) >= 10)
    .sort((a, b) => b.note - a.note || (b.avis || 0) - (a.avis || 0))
    .slice(0, n);
}

function enrichir(fiche) {
  const categorie = categorieParSlug(fiche.categorie);
  return {
    ...fiche,
    url: urlFiche(fiche),
    categorie_nom: categorie?.nom || fiche.categorie,
    categorie_emoji: categorie?.emoji || "•",
    indexable: !fiche.exemple && fiche.statut === ETATS.PUBLIEE,
  };
}

/**
 * Homonymes (deux « Tang Frères » à Paris, même catégorie) : on ajoute la rue
 * au titre, au titre SERP et à la dernière étape du fil d'Ariane, sinon deux
 * pages portent le même titre et le contrôle bloque toute la mise en ligne.
 * Les fiches restent intactes sur le disque : la distinction est calculée ici.
 */
function distinguerHomonymes(fiches) {
  const groupes = new Map();
  for (const f of fiches) {
    const cle = `${f.categorie}|${f.ville_slug}|${String(f.nom).toLowerCase()}`;
    if (!groupes.has(cle)) groupes.set(cle, []);
    groupes.get(cle).push(f);
  }
  for (const groupe of groupes.values()) {
    if (groupe.length < 2) continue;
    for (const f of groupe) {
      const rue = (f.adresse?.rue || "").replace(/^\d+[a-zA-Z]?(\s*(bis|ter))?,?\s*/i, "").trim();
      const precision = rue || f.adresse?.code_postal || f.slug;
      f.nom_distinct = `${f.nom} (${precision})`;
      const r = f.redaction ? { ...f.redaction } : {};
      if (r.titre) r.titre = r.titre.split(f.nom).join(f.nom_distinct);
      if (r.meta_titre) {
        const t = r.meta_titre.split(f.nom).join(f.nom_distinct);
        r.meta_titre = t.length <= 70 ? t : `${f.nom_distinct} à ${f.ville}`;
      }
      f.redaction = r;
    }
  }
}

export default function () {
  const toutes = lireFiches().map(enrichir);
  const publiees = toutes.filter((f) => f.statut === ETATS.PUBLIEE);
  distinguerHomonymes(publiees);
  // Seules les fiches « retiree » produisent une règle dans le .htaccess.
  // Les « archivee » ont vu leur règle purgée : elles ne génèrent plus rien.
  const retirees = toutes.filter((f) => f.statut === ETATS.RETIREE);
  const archivees = toutes.filter((f) => f.statut === ETATS.ARCHIVEE);

  // --- Catégories.
  //     Une catégorie est publiée dès qu'elle a hébergé au moins une fiche,
  //     même si toutes ont été retirées depuis : sa page reste la cible des
  //     redirections 301 émises pour ces fiches. Une catégorie vidée est
  //     conservée mais passée en noindex plutôt que supprimée — supprimer la
  //     cible d'une 301 la transformerait en 404, ce qui gâche l'autorité
  //     transmise et dégrade l'expérience.
  const categories = taxonomie
    .map((c) => {
      const fiches = publiees.filter((f) => f.categorie === c.slug);
      // Les archivées comptent aussi : leur page catégorie a pu être indexée,
      // et la faire disparaître transformerait une URL connue en 404.
      const anciennes = [...retirees, ...archivees].filter((f) => f.categorie === c.slug);
      const villes = [...new Set(fiches.map((f) => f.ville_slug))];
      return {
        ...c,
        fiches,
        nombre: fiches.length,
        villes,
        vide: fiches.length === 0,
        historique: fiches.length + anciennes.length,
      };
    })
    .filter((c) => c.historique > 0);

  // --- Villes
  const parVille = new Map();
  for (const f of publiees) {
    if (!parVille.has(f.ville_slug)) {
      parVille.set(f.ville_slug, {
        slug: f.ville_slug,
        nom: f.ville,
        code_postal: f.adresse?.code_postal || "",
        departement: f.adresse?.departement || "",
        fiches: [],
      });
    }
    parVille.get(f.ville_slug).fiches.push(f);
  }
  const villes = [...parVille.values()]
    .map((v) => ({
      ...v,
      nombre: v.fiches.length,
      categories: [...new Set(v.fiches.map((f) => f.categorie))],
    }))
    .sort((a, b) => b.nombre - a.nombre || a.nom.localeCompare(b.nom, "fr"));

  // --- Couples catégorie × ville : les pages les plus recherchées
  //     (« boulangerie à Nevers »). Générées à partir de 1 fiche : elles
  //     servent aussi de cible de redirection 301 quand une fiche est retirée.
  const couples = [];
  for (const c of categories) {
    for (const villeSlug of c.villes) {
      // Les établissements les plus commentés d'abord : ce sont ceux que les
      // visiteurs cherchent, et que Google explore en priorité.
      const fiches = c.fiches
        .filter((f) => f.ville_slug === villeSlug)
        .sort((a, b) => (b.avis || 0) - (a.avis || 0) || a.nom.localeCompare(b.nom, "fr"));
      const ville = parVille.get(villeSlug);
      couples.push({
        categorie: c,
        ville: { slug: ville.slug, nom: ville.nom, code_postal: ville.code_postal },
        fiches,
        nombre: fiches.length,
        sousTypes: compterSousTypes(fiches),
        mieuxNotees: mieuxNotees(fiches),
        url: `/${c.slug}/${villeSlug}/`,
      });
    }
  }

  // --- Nouveautés : les dernières fiches publiées, tous secteurs confondus
  const nouveautes = [...publiees]
    .sort((a, b) => (b.dates?.publication || "").localeCompare(a.dates?.publication || ""))
    .slice(0, 60);

  // --- Pages paginées prêtes à consommer par les gabarits
  const pagesCategorie = categories.flatMap((c) =>
    paginer(c.fiches, `/${c.slug}/`, { categorie: c })
  );
  const pagesVille = villes.flatMap((v) =>
    paginer(v.fiches, `/villes/${v.slug}/`, { ville: v })
  );
  const pagesCouple = couples.flatMap((c) =>
    paginer(c.fiches, c.url, { categorie: c.categorie, ville: c.ville, nombre: c.nombre, sousTypes: c.sousTypes, mieuxNotees: c.mieuxNotees })
  );

  // Nouveautés groupées par date de publication (Nunjucks ne sait pas
  // conserver un accumulateur d'une itération à l'autre : on groupe ici).
  const nouveautesParJour = [];
  for (const f of nouveautes) {
    const jour = f.dates?.publication || "";
    const dernier = nouveautesParJour[nouveautesParJour.length - 1];
    if (dernier && dernier.date === jour) dernier.fiches.push(f);
    else nouveautesParJour.push({ date: jour, fiches: [f] });
  }

  const journal = lireJournal();

  // --- Alias de catégorie : anciennes ou fausses orthographes d'un slug
  //     (« loisirs-sports » pour « loisirs-sport-culture »), rencontrées
  //     dans des URLs saisies à la main sur Google Maps. Chacune produit une
  //     règle 301 dans le .htaccess vers le slug réel, sous-chemin conservé.
  //     Toute la taxonomie est parcourue, même les catégories sans fiche.
  const aliasCategories = taxonomie.flatMap((c) =>
    (c.alias || []).map((alias) => ({ alias, slug: c.slug }))
  );

  return {
    aliasCategories,
    fiches: publiees,
    toutes,
    retirees,
    archivees,
    categories,
    villes,
    couples,
    pagesCategorie,
    pagesVille,
    pagesCouple,
    nouveautes,
    nouveautesParJour,
    journal,
    stats: {
      fiches: publiees.length,
      retirees: retirees.length,
      archivees: archivees.length,
      categories: categories.length,
      villes: villes.length,
      avecBacklink: publiees.filter((f) => f.backlink?.etat === "present").length,
      enAttente: publiees.filter((f) => !f.backlink?.premiere_detection).length,
      derniereMaj: publiees.reduce((m, f) => ((f.dates?.maj || "") > m ? f.dates.maj : m), ""),
    },
  };
}
