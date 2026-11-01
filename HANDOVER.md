# HANDOVER — prochaines étapes

Pistes de développement pour la suite. Les règles de contribution
(changelog, versionnement, commits) sont dans `AGENTS.md`.

## 1. Toggle thème clair / sombre

Aujourd'hui, le thème suit automatiquement le système :
`sidepanel.css` définit les couleurs claires dans `:root` et les couleurs
sombres dans un `@media (prefers-color-scheme: dark)`.

Pistes d'implémentation :

- Ajouter un bouton dans les contrôles (à côté du sélecteur de modèle et
  du toggle Réflexion), avec trois états : **auto** (comportement actuel),
  **clair**, **sombre**.
- Déplacer les variables sombres de la media query vers une règle
  `:root[data-theme="dark"]` (et inversement
  `:root[data-theme="light"]`), puis poser l'attribut `data-theme` sur
  `<html>` ou `<body>` selon le choix ; en mode auto, laisser la media
  query s'appliquer.
- Persister le choix dans `chrome.storage.local` (ex. `mistralTheme`),
  le restaurer dans `loadSettings()`, l'appliquer dans `init()`.
- Points d'attention : le panneau latéral est un document distinct de la
  page ; les icônes SVG (chip de contexte) utilisent `currentColor` et
  suivront naturellement ; penser au re-rendu des bulles Markdown (les
  couleurs sont en variables CSS, rien à recalculer).

## 2. Paramétrage de la langue de l'interface

Objectif : permettre de choisir la langue de tous les libellés de
l'extension parmi le français (langue actuelle), l'anglais, l'espagnol,
l'italien, le portugais et l'allemand.

Chaînes concernées (liste non exhaustive, à recenser via
`sidepanel.html` et `sidepanel.js`) :

- libellés des deux modes (Chat, Transcription) et boutons d'action
  (Nouvelle conversation, Historique, Paramètres) ;
- toggles « Réflexion » et « Diarisation », sélecteur de langue de
  transcription, chronomètre ;
- boutons « Copier », « Exporter en Markdown » et leurs états de
  confirmation (« Copié », « Exporté ») ;
- messages système (bienvenue, erreurs, avertissements), dialogues clé
  API, en-tête et métadonnées des transcriptions (« Locuteur N », durée),
  panneau d'historique.

Pistes d'implémentation :

- Deux approches possibles :
  1. `chrome.i18n` (dossier `_locales/` avec `messages.json` par langue,
     clé `default_locale` dans `manifest.json`) — standard Chrome, mais
     lié à la langue du navigateur sauf à passer par `getMessage()`
     explicitement partout ;
  2. dictionnaire JS centralisé (objet `UI_STRINGS` par langue dans un
     fichier dédié chargé avant `sidepanel.js`, ou en tête de
     `sidepanel.js`), avec une fonction `t(key)` — plus simple à câbler
     sur une interface qui construit ses libellés dynamiquement, et sans
     build ; recommandé pour ce dépôt.
- Persister le choix dans `chrome.storage.local` (ex. `mistralUiLang`),
  l'appliquer à l'ouverture et à chaque changement (re-rendu des zones
  statiques de `sidepanel.html` et des messages dynamiques).
- Décision à prendre : le prompt système envoyé au modèle est
  aujourd'hui rédigé en français (consigne « Réponds en français ») ;
  l'adapter à la langue d'interface choisie, ou le laisser indépendant
  (l'utilisateur peut déjà demander une autre langue au modèle).
- Le français reste la langue de référence du dépôt (commits, changelog,
  commentaires).

## 3. Diagramme Mermaid du flux de données

Objectif : documenter visuellement l'architecture de l'extension avec un
diagramme [Mermaid](https://mermaid.js.org/), rendu nativement par GitHub
dans les blocs ` ```mermaid ` du Markdown (aucun build nécessaire, en phase
avec le dépôt).

Flux à couvrir (recensé depuis le code) :

- `background.js` (service worker) : `onInstalled` et clic sur l'icône →
  ouverture du panneau latéral (`chrome.sidePanel`) ; il n'héberge aucun
  appel réseau ni stockage, tout passe par `sidepanel.js` ;
- `chrome.storage.local` : clé API (`mistralApiKey`), réglages
  (`mistralModel`, `mistralReasoning`, `mistralMode`, `mistralDiarize`,
  `mistralSTTLang`) et données (`conversations`, `transcriptions`) ;
- `sidepanel.js` (chat) : question + historique + sélection de texte →
  `POST /v1/chat/completions` → rendu Markdown des bulles, copie et export ;
- `sidepanel.js` (transcription) : capture audio (chronomètre, diarisation)
  → `POST /v1/audio/transcriptions` (Voxtral) → export Markdown, historique
  des transcriptions ;
- contexte page : sélection de texte et récupération de PDF via
  `activeTab` / `host_permissions` (dont `vendor/pdf.worker.min.js`).

Pistes d'implémentation :

- Emplacement : section dédiée dans `README.md` (le diagramme sert alors
  aussi de documentation utilisateur), ou fichier `docs/architecture.md`
  si le README doit rester court ; une seule source de vérité.
- Deux diagrammes complémentaires plutôt qu'un seul : un `flowchart` des
  composants (panneau, service worker, stockage, APIs Mistral, page
  courante) et un `sequenceDiagram` pour un tour de chat (saisie →
  assemblage du prompt avec sélection → API → rendu, persistance de la
  conversation).
- Points d'attention : ne jamais faire figurer la clé API dans le schéma
  (elle reste une donnée de `chrome.storage.local`) ; garder le diagramme à
  jour à chaque évolution du flux (le voir comme un fichier de code, pas
  une illustration figée) ; valider le rendu sur GitHub après rédaction,
  la syntaxe Mermaid est susceptible d'évoluer.

## 4. Panneau « Fact Checking » en temps réel

Objectif : ajouter un troisième mode complémentaire à Chat et
Transcription : pendant la transcription en direct d'un flux audio
(Voxtral), un second LLM détecte les assertions vérifiables du transcript
en cours de construction, puis les confronte à des corpus de connaissances
— appels API directs ou connecteurs MCP (data.gouv.fr, INSEE, DREES,
Eurostat, ADEME, RTE/électricité, etc.) — et affiche un verdict sourcé
(vérifié / réfuté / invérifiable) pour chaque assertion.

Pistes d'implémentation (pipeline à trois étages) :

1. **Transcription temps réel** : aujourd'hui l'audio n'est envoyé qu'à
   l'arrêt (`handleRecordingStop`), bien que `MediaRecorder` produise déjà
   des chunks chaque seconde (`mediaRecorder.start(1000)`). Il faut
   transcrire au fil de l'eau par fenêtres glissantes (10–30 s, gestion du
   chevauchement et de la jointure du texte entre segments), en respectant
   la clé d'API unique et les limites de débit de l'API.
2. **Détection d'assertions** : appel `chat/completions` sur le dernier
   segment du transcript (modèle léger type `mistral-small-latest`, sans
   réflexion) avec un prompt d'extraction : assertions factuelles
   vérifiables, dédoublonnées, hors opinions et hors annonces ; renvoyer
   un objet structuré (JSON) plutôt que du texte libre.
3. **Vérification** : pour chaque assertion, choisir le corpus pertinent,
   interroger l'API ou le connecteur MCP, puis confronter l'assertion aux
   données récupérées (soit par comparaison déterministe, soit par un
   dernier appel LLM qui cite la source brute) et trancher : vrai,
   faux, ou invérifiable avec citation.

Accès aux corpus — deux voies à arbitrer :

- appels REST directs depuis l'extension (ajouter les domaines aux
  `host_permissions` du `manifest.json` ; vérifier CORS et authentification
  — beaucoup de ces API publiques n'exigent pas de clé, ce qui évite la
  gestion d'un second trousseau) ;
- connecteurs MCP : l'extension n'a aujourd'hui aucune passerelle MCP ;
  il faudrait en introduire une (probablement dans `background.js`, qui
  n'héberge encore aucun appel réseau, ou via un serveur local séparé) —
  plus lourd, mais mutualise l'accès à de nombreuses sources.

Interface et persistance :

- troisième bouton `data-mode="factcheck"` dans le `.mode-toggle` (la
  variable `currentMode` et la clé `mistralMode` passent de deux à trois
  valeurs) ; réutiliser le flux de capture audio du mode Transcription
  (getDisplayMedia → MediaRecorder) ;
- rendu : transcript défilant + liste d'assertions avec statut (« en cours
  de vérification », vérifié, réfuté, invérifiable) et lien vers la source ;
  réutiliser le style des statuts du mode Transcription ;
- persister les sessions dans `chrome.storage.local` (ex. `factchecks`),
  au même titre que `conversations` et `transcriptions`, avec historique et
  export.

Points d'attention :

- coût API : chaque segment peut déclencher deux appels LLM plus N appels
  de corpus — borner la fréquence d'analyse (lots de segments, anti-flood,
  cache par assertion déjà vérifiée) ;
- latence : les verdicts arriveront en retard sur le discours ; l'UI doit
  afficher l'état « en cours » sans bloquer le transcript ;
- confidentialité : le contenu audio/texte et les requêtes de vérification
  partent vers des services tiers — l'informer explicitement dans
  l'interface du mode ;
- fiabilité : la vérification par LLM peut elle-même halluciner ; toujours
  citer la donnée brute de la source et laisser l'utilisateur trancher,
  ne jamais présenter un verdict comme définitif ;
- déduplication : une même assertion répétée dans le discours ne doit être
  vérifiée qu'une fois (hash normalisé de l'assertion).

## 5. Envoi du transcript à un agent Mistral

Objectif : après une session de transcription (ou de chat), permettre à
l'utilisateur d'envoyer le transcript à un agent Mistral configuré dans
son propre compte — par exemple pour le résumer ou en extraire les actions
à faire.

Pistes d'implémentation :

- L'extension n'a aujourd'hui aucun appel vers l'API Agents ; le point
  d'entrée est le endpoint `chat/completions` de l'API Mistral avec un
  `agent` (identifiant de l'agent du compte) en plus du champ `model` déjà
  utilisé — la clé `mistralApiKey` existante sert aussi aux agents, pas de
  second trousseau à gérer.
- Interface : bouton « Envoyer à un agent » dans les contrôles du mode
  Transcription (à côté de « Exporter en Markdown » et « Copier »),
  déroulant des agents du compte (récupérés via l'API Agents au premier
  usage, mis en cache dans `chrome.storage.local`) ; choix de l'action à
  la charge de l'agent lui-même (son prompt système définit s'il résume,
  extrait des actions, etc. — pas besoin de dupliquer ces consignes dans
  l'extension).
- Réutilisation : le rendu du résultat peut passer par le même
  `renderMarkdown()` que les bulles de chat ; persister les envois comme
  des conversations de chat ordinaires (clé `conversations`) ou dans un
  historique dédié.
- Points d'attention : taille du transcript envoyé en un seul message
  (le borner, cf. la piste « Borne de sécurité » de la section Divers) ;
  l'agent répond avec la clé API de l'utilisateur, donc avec son quota —
  pas d'envoi automatique, toujours sur action explicite ; prévoir l'état
  d'erreur clair si l'identifiant d'agent n'existe plus côté compte.

## 6. Renommage des locuteurs après transcription

Objectif : la diarisation produit des étiquettes génériques
« Locuteur 1 », « Locuteur 2 »… Permettre à l'utilisateur de renommer les
locuteurs une fois le transcript obtenu, et faire porter ces noms réels
par l'export Markdown comme par l'affichage.

État actuel du code (points d'ancrage) :

- `groupSegmentsBySpeaker()` fabrique les libellés depuis
  `seg.speaker_id` (`Locuteur N`) ou `seg.speaker`, et regroupe les
  segments consécutifs par locuteur ;
- `buildTranscriptionMarkdown()` reprend tels quels les `label` issus du
  regroupement ; l'affichage à l'écran suit la même source ;
- les transcriptions persistées (`chrome.storage.local`, clé
  `transcriptions`) stockent `segments` (donc `speaker_id`) mais aucun
  champ de noms personnalisés.

Pistes d'implémentation :

- Ajouter un champ `speakerNames` (dictionnaire `speaker_id` → nom choisi)
  sur l'enregistrement de transcription ; garder `segments` intact comme
  source de vérité, les noms ne sont qu'une couche de présentation —
  rétrocompatible avec les transcriptions déjà enregistrées (absence du
  champ = libellés génériques actuels).
- Rendre le libellé paramétrable : passer une carte de noms à
  `groupSegmentsBySpeaker()` / `buildTranscriptionMarkdown()` et à
  l'affichage, avec repli sur `Locuteur N` quand le locuteur n'est pas
  renommé ; une seule fonction de résolution du libellé pour éviter des
  dérives entre écran et export.
- Interface : dans le rendu diarisé, un clic sur l'en-tête de locuteur
  (ou un bouton dédié) ouvre un champ de saisie inline ; mise à jour
  immédiate du rendu et persistance via la clé `transcriptions` existante.
- Points d'attention : le renommage doit survivre à la ré-ouverture depuis
  l'historique (d'où le stockage dans l'enregistrement, pas en variable
  d'état éphémère) ; validation du nom saisi (non vide, tronqué à une
  longueur raisonnable) ; l'export Markdown doit refléter les noms
  renommés sans exception — c'est le critère d'acceptation de la
  fonctionnalité.

## 7. Saisie vocale de la question en mode Chat

Objectif : dans le mode Chat, ajouter une icône micro à côté de la fenêtre
de saisie (`.composer-row`, le `textarea#promptInput` au placeholder
« Posez une question sur cette page… ») ; d'un clic, l'utilisateur parle
sa question, un modèle speech-to-text de Mistral (Voxtral, déjà utilisé en
mode Transcription) la transforme en texte qui s'insère dans la fenêtre
de saisie.

Interface au clic sur l'icône micro (deux ajouts dans le composer) :

- un toggle « Envoi auto » (On/Off) : On = l'envoi lance les deux étapes
  d'un coup (speech-to-text puis envoi de la question) ; Off = seule
  l'étape de transcription est lancée, l'utilisateur relit le texte avant
  de l'envoyer ;
- un second bouton dont l'aspect et le comportement suivent le toggle :
  flèche vers le haut quand « Envoi auto » est On (les deux étapes),
  signe validé quand il est Off (transcription seule, le texte atterrit
  dans `#promptInput` et l'utilisateur presse Envoyer lui-même).

Pistes d'implémentation :

- Capture : réutiliser `getUserMedia()` (micro du panneau latéral —
  différent du `getDisplayMedia()` du mode Transcription, qui capture
  l'audio d'un onglet) ; `MediaRecorder` en `audio/webm;codecs=opus`,
  déjà le format accepté par `STT_API_URL` (`/v1/audio/transcriptions`).
- Transcription : refactoriser l'appel existant du mode Transcription en
  une fonction réutilisable (sans diarisation ni granularité
  d'horodatage pour la question vocale), même clé `mistralApiKey`.
- Persistance : mémoriser le toggle « Envoi auto » dans
  `chrome.storage.local` (ex. `mistralVoiceAutoSend`), le restaurer dans
  `loadSettings()`.
- Points d'attention : micro du panneau latéral vs audio d'onglet
  (permissions et retour audio possibles — couper la piste dès l'envoi) ;
  limiter la durée d'enregistrement (question courte) ; ne pas écraser le
  texte déjà saisi dans `#promptInput` (insertion à la position du
  curseur, ou remplacement seulement si le champ est vide) ; indisposer le
  bouton pendant le traitement et annuler proprement si l'utilisateur
  change de mode ; le flux ne doit pas contourner le rattachement de la
  sélection de texte à chaque question (cf. 1.7.0).

## 8. Lecture audio des réponses (text-to-speech)

Objectif : en mode Chat, une icône (triangle « Play » ou haut-parleur) en
bas à droite de chaque paragraphe des réponses du modèle ; au clic, appel
API vers un modèle text-to-speech en envoyant le texte du paragraphe, et
lecture audio du résultat.

État actuel du code (points d'ancrage) :

- les bulles de réponse sont construites par `addAssistantBubble()`,
  qui remplit `answerEl` (`.answer-content`) via `renderMarkdown()` ; le
  contenu Markdown y est rendu en éléments `p`, listes, etc. — le bouton
  se rattache à chaque paragraphe du bloc, indépendamment du modèle
  sélectionné (`mistral-small-latest`, `mistral-medium-latest`,
  `mistral-large-4-0`, `zai-glm-5-3`…) ;
- les bulles sont re-rendues depuis l'historique (`conversations`), donc
  les boutons doivent être recréés à chaque affichage, pas seulement au
  streaming.

Pistes d'implémentation :

- Vérifier d'abord l'offre TTS de Mistral : à ce jour l'API publique
  expose le speech-to-text (Voxtral) mais pas de modèle text-to-speech —
  si aucun endpoint n'est disponible, deux voies : attendre/suivre la
  sortie d'un modèle TTS Mistral, ou passer par une alternative
  (repli local `speechSynthesis` de Web Speech API : gratuit, hors
  réseau, mais voix selon le système ; ou API tiers — contredit la
  promesse « appels réseau vers l'API Mistral uniquement » du README, à
  arbitrer explicitement).
- Si endpoint Mistral TTS : `fetch` du texte du paragraphe → blob audio
  (`audio/mpeg` ou similaire) → `URL.createObjectURL` + `new Audio()`,
  lecture sans dépendance ; couper la lecture au clic suivant (toggle
  lecture/arrêt) ; mettre en évidence le paragraphe en cours de lecture.
- Interface : bouton discret en fin de paragraphe au survol, style
  cohérent avec les icônes SVG existantes (`currentColor`, cf. la
  section 1) ; penser à l'accessibilité (`aria-label`, focus clavier).
- Points d'attention : coût API (chaque paragraphe lu = un appel ;
  proposer plutôt la lecture bulle entière si le coût devient sensible) ;
  texte Markdown vs texte brut — retirer la syntaxe (astérisques, liens,
  tables) avant l'envoi au TTS, en gardant le texte des liens ; ne pas
  empiler deux lectures simultanées (une seule à la fois) ; nettoyer les
  `ObjectURL` après usage.

## Divers — candidats vus dans le CHANGELOG

Sans urgence, listés comme pistes futures si le besoin apparaît :

- Borne de sécurité sur la taille de l'historique de conversation
  (renvoyé intégralement à chaque tour ; cf. limites de la version
  1.3.0).
- Support de la sélection de texte dans les iframes.
- OCR pour les PDF scannés (probablement hors de portée).
