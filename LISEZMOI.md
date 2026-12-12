# Prêts & Épargne

Petite appli pour smartphone qui fonctionne hors connexion. Toutes les données restent dans le téléphone (stockage local du navigateur) : rien n'est envoyé nulle part.

## Ce qu'elle fait

- **Prêts d'argent** : à qui, combien, date, échéance de retour, remboursements partiels, reste dû.
- **Prêts d'objets** : quel objet, à qui (ou de qui), valeur estimée, date de retour prévue, rendu ou non.
- Dans les deux sens : ce que j'ai prêté et ce que j'ai emprunté.
- Alertes visuelles : retards et échéances des 7 prochains jours sur l'accueil.
- **Vue par personne** : pour chaque emprunteur ou prêteur, ce qu'il vous doit, ce que vous lui devez, le solde net et ses objets. Filtres « Mes emprunteurs » / « Mes prêteurs ».
- **Épargne par projets** : un projet (ex. Voyage en Algérie) regroupe plusieurs enveloppes (billets, cadeaux…). Chaque enveloppe a sa date de début, sa date objectif, son montant visé, ses dépôts et retraits datés, et le montant à mettre de côté chaque mois pour tenir l'objectif. Icône par défaut : drapeau algérien 🇩🇿.
- **Photos** des objets prêtés, ou d'un reçu / d'une reconnaissance de dette pour un prêt d'argent (6 par prêt).
- Sauvegarde / restauration **chiffrée par mot de passe** (fichier JSON) et export CSV pour Excel ou LibreOffice.
- **Rappels** : notifications avant les échéances, et ajout des échéances à l'agenda du téléphone.
- **Code PIN** de 4 à 6 chiffres à l'ouverture.

## Rappels : ce qui marche où

Sans serveur, le téléphone doit réveiller l'appli lui-même pour vérifier les échéances. Ça dépend du système :

| | Notifications appli fermée | Ajout à l'agenda |
|---|---|---|
| Android + Chrome, appli **installée** | Oui, environ une fois par jour (Android choisit l'heure) | Oui |
| Android, appli non installée | Non | Oui |
| iPhone | Non (Apple l'interdit sans serveur d'envoi) | Oui |

L'ajout à l'agenda est la méthode la plus fiable : bouton 📅 dans le détail d'un prêt, ou *Réglages > Ajouter toutes les échéances à l'agenda*. L'agenda prévient à 9 h le jour J et quelques jours avant (selon le réglage « Prévenir »). Attention : si vous modifiez une date dans l'appli ensuite, il faut refaire l'ajout ; l'événement est mis à jour s'il a été importé dans le même agenda.

Réglages > *Masquer noms et montants* : la notification dit seulement « 2 échéances sont à vérifier », pour que rien ne s'affiche sur l'écran verrouillé. Cette option s'active toute seule quand on met un code PIN.

## Code PIN

- Réglages > *Activer un code PIN* : de 4 à 6 chiffres. Les codes trop faciles (0000, 1234, 123456, 121212…) sont refusés. Le code est demandé à l'ouverture, puis quand on revient dans l'appli après le délai choisi (immédiat, 1, 5 ou 15 minutes).
- Après 5 erreurs, blocage de 30 secondes, qui double à chaque nouvelle série d'erreurs.
- **Code oublié** : il n'y a pas de récupération possible. La seule issue est d'effacer les données puis de restaurer une sauvegarde. Le code n'est pas inclus dans les sauvegardes, et restaurer une sauvegarde ne change pas le code en place.
- Le PIN empêche quelqu'un qui prend le téléphone en main d'ouvrir l'appli. Ce n'est pas un chiffrement : une personne qui a le téléphone déverrouillé, un câble et des connaissances techniques peut lire les données du navigateur. Le vrai rempart reste le verrouillage du téléphone lui-même.

## Installer l'appli sur le téléphone

Pour s'installer comme une vraie appli (icône sur l'écran d'accueil, fonctionnement hors ligne), le navigateur exige que les fichiers soient servis une première fois en **https**. Il faut donc les déposer sur un hébergement statique gratuit. Ce n'est pas un serveur qui garde vos données : il fournit seulement les fichiers de l'appli au premier chargement, ensuite tout tourne sur le téléphone, même en mode avion.

Le plus simple, **GitHub Pages** :
1. Créer un dépôt sur github.com et y envoyer les fichiers de ce dossier (`index.html`, `manifest.webmanifest`, `sw.js`, `icon-192.png`, `icon-512.png`).
2. Réglages du dépôt > Pages > Source : branche `main`, dossier `/ (root)`.
3. Ouvrir l'adresse donnée (`https://<pseudo>.github.io/<depot>/`) sur le téléphone.

Autres options sans compte technique : Netlify Drop (glisser-déposer le dossier sur app.netlify.com/drop) ou Cloudflare Pages.

Puis sur le téléphone :
- **Android (Chrome)** : menu ⋮ > *Installer l'application* (ou *Ajouter à l'écran d'accueil*).
- **iPhone (Safari)** : bouton Partager > *Sur l'écran d'accueil*.

### Sans aucun hébergement

On peut aussi copier `index.html` sur le téléphone et l'ouvrir directement depuis le gestionnaire de fichiers. Ça marche sur Android (avec Chrome ou Firefox), mais ce n'est pas installable, et sur iPhone les données ne se conservent pas de façon fiable dans ce mode. À réserver au dépannage.

## Important : les sauvegardes

Comme tout est stocké dans le téléphone, effacer les données du navigateur, désinstaller l'appli ou changer de téléphone fait tout perdre. Faites régulièrement **Réglages > Exporter une sauvegarde** et gardez le fichier ailleurs (mail, Drive, ordinateur). Mettez un mot de passe : le fichier est alors chiffré (AES-256) et illisible sans lui. Notez ce mot de passe hors du téléphone, sans lui la sauvegarde est perdue. L'appli rappelle de le faire si la dernière sauvegarde date de plus de 30 jours.

Sur iPhone, Safari peut effacer les données d'un site non utilisé pendant plusieurs semaines. Une fois l'appli ajoutée à l'écran d'accueil ce risque disparaît, mais la sauvegarde reste conseillée.

## Sécurité

Ce qui est en place :

- **Aucun serveur, aucun service tiers** : pas de compte, pas de publicité, pas de statistiques, aucune bibliothèque chargée depuis internet. Les données ne quittent le téléphone que si vous exportez une sauvegarde.
- **Politique de sécurité du contenu (CSP)** : la page n'exécute que son propre fichier `app.js` et ne peut contacter aucun autre site. Même si du texte malveillant arrivait dans l'appli, il ne pourrait pas s'exécuter ni envoyer vos données ailleurs.
- **Données importées revérifiées** : un fichier de sauvegarde piégé (identifiants, montants ou dates contenant du code) est nettoyé champ par champ avant d'être chargé. Les photos importées sont réencodées.
- **Code PIN** dérivé avec PBKDF2 (150 000 itérations) et blocage progressif après 5 erreurs.
- **Sauvegardes chiffrées** en AES-256-GCM, clé dérivée du mot de passe (PBKDF2, 310 000 itérations).
- **Photos nettoyées** : réduites et réencodées, ce qui supprime les métadonnées (position GPS, modèle du téléphone).
- **Export tableur** protégé contre l'injection de formules Excel.
- L'appli refuse de s'afficher dans le cadre d'un autre site.

Les limites, à connaître :

- Le code PIN bloque l'accès à l'appli, il ne chiffre pas les données du téléphone. Quelqu'un qui a le téléphone déverrouillé, un câble et des connaissances techniques peut les lire. Verrouillez le téléphone lui-même avec un code solide.
- **Le point le plus sensible, c'est votre compte GitHub** : quelqu'un qui en prendrait le contrôle pourrait modifier l'appli, et la version piégée arriverait sur votre téléphone à la mise à jour suivante. Activez la double authentification (GitHub > Settings > Password and authentication > Two-factor authentication) et ne donnez à personne l'accès en écriture au dépôt.
