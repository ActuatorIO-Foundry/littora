# Double authentification facultative des membres (#26)

Le pilote privé propose **Google puis une passkey** à chaque nouvelle session
du membre qui l’a activée. Le téléphone ou le gestionnaire de passkeys du membre
peut convenir : une clé physique dédiée n’est pas imposée. Ce parcours ne donne
aucun droit de gestion. La politique des accès privilégiés reste distincte (#97).

## Parcours de recette

1. Se connecter au [pilote Google](RECETTE-GOOGLE.md), ouvrir « Double
   authentification » dans les dix minutes suivant la création de la session,
   puis « Activer avec une passkey ». Valider sur l’appareil. Enregistrer le
   code de secours en dehors de cet appareil : il n’est affiché qu’une fois.
2. Toutes les sessions Littora précédentes doivent être fermées. Se reconnecter :
   Google seul ne doit plus ouvrir de session ; confirmer avec la passkey.
   Vérifier que la page affiche la date de l’activation.
3. Sans cette passkey, recommencer chez Google, choisir « Ma passkey n’est
   plus disponible », saisir le code hors ligne et **enregistrer une nouvelle
   passkey**. Le code ne délivre pas de session. Conserver le nouveau code ;
   se reconnecter avec Google et la nouvelle passkey. Vérifier que l’ancienne
   passkey, l’ancien code et les sessions précédentes ne fonctionnent plus.
4. La désactivation exige une session récente et la passkey active, ferme
   toutes les sessions et invalide le secours. Vérifier que la connexion Google
   seule est de nouveau possible et que l’avis daté est visible.

Pas de récupération par simple e-mail ni par le support. Si la passkey **et**
le code ont été perdus, la récupération n’est pas disponible. Si seul le code
n’a pas été conservé, se reconnecter avec la passkey, désactiver puis réactiver
pour obtenir un nouveau code. Une session récente ne prouve pas que Google a
redemandé le mot de passe. Le service vérifie origine, RP ID, défi et vérification
de l’utilisateur. Chaque tentative est liée au navigateur, expire après cinq
minutes et est consommée à la confirmation ; trois essais de secours sont
possibles par vérification Google. Le pilote est mono-instance.

## Stockage et notification

Sur la **base privée de recette** uniquement, après les scripts membres 0001
et 0002, un opérateur habilité applique une fois `infra/members/0003_factors.sql`.
Ce script ne fait pas partie des migrations du catalogue. Le service de
connexion requiert le nouveau schéma ; un ancien émetteur ne peut pas ouvrir
de session Google seule pour un compte protégé. La base conserve la clé
publique et l’empreinte du secours, jamais le code en clair.

L’activation, le remplacement et la désactivation inscrivent un avis dans la
même transaction que la révocation des sessions. Le dernier changement reste
visible dans le compte. Pour un **avis indépendant de la connexion**, provisionner
un relais privé et une destination préalablement vérifiée par le membre. Le
pilote Google ne collecte pas d’e-mail et ne devine aucune destination.

- Exécuter séparément `node apps/api/scripts/member-security-notices.cjs`
  (par exemple toutes les cinq minutes). Fournir exclusivement à ce processus
  `MEMBER_NOTICE_DATABASE_URL` (login dédié du groupe `littora_factor_notifier`),
  `MEMBER_NOTICE_URL` (HTTPS fixe) et `MEMBER_NOTICE_TOKEN` depuis le coffre.
  Valider les certificats, y compris pour PostgreSQL ; ne rien ajouter au Compose public.
- Le relais reçoit un identifiant d’avis, un identifiant de membre opaque, le
  changement et sa date. Il doit dédupliquer la clé `Idempotency-Key`, router
  via l’association privée vérifiée et répondre **204 seulement après prise
  en charge durable**. Sans destination, ne pas acquitter. Aucun cookie, code,
  sujet Google, contenu de requête ou coordonnée de destinataire dans les logs.
- Un passage traite au plus 50 avis. Après erreur, l’avis reste en file avec
  le même identifiant. Surveiller l’âge du plus ancien avis et les échecs ; un
  relais en panne ne doit pas annuler une révocation. Avant ouverture, tester
  une réception effective sur un canal indépendant, puis une panne et sa reprise.

## Retour arrière et restauration

Arrêter le pilote en cas de doute. **Ne pas revenir au schéma 0002** pour
annuler un déploiement. Avant de reconnecter une restauration privée, vider
les sessions, réconcilier les effacements **et** les derniers changements de
facteur depuis la sauvegarde, depuis une source privée fiable et à jour.
Une ancienne copie pourrait réactiver une ancienne passkey, un code consommé
ou la connexion Google seule. Sans preuve de l’état courant, garder la
restauration hors ligne. Lors d’une reprise de file, conserver les identifiants
d’avis et la déduplication du relais. Ne pas déposer de sauvegardes dans Git.

La recette automatisée utilise une base jetable, deux authentificateurs
virtuels, un fournisseur simulé et un relais de test. Elle ne remplace pas
l’essai sur l’origine HTTPS de recette, le consentement réel (#106), la
réception de l’avis sur le canal choisi ni l’exercice de restauration hors hôte.
