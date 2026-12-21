
const express = require('express');

const router = express.Router();

const { handleStripeWebhook } = require('../controllers/paymentController');

/**
 * @swagger
 * tags:
 *   name: Paiement
 *   description: Préparation et confirmation des paiements Stripe
 */

/**
 * @swagger
 * /api/webhook:
 *   post:
 *     summary: "C29 — Webhook Stripe : confirmation des paiements (appelé par Stripe uniquement)"
 *     tags: [Paiement]
 *     description: |
 *       Reçoit les événements Stripe `payment_intent.succeeded` et `payment_intent.payment_failed`.
 *       La signature est vérifiée avec STRIPE_WEBHOOK_SECRET ; le corps doit rester brut (non parsé en JSON).
 *       Une commande n'est validée que si le montant encaissé correspond exactement à son total ;
 *       le panier de l'utilisateur est alors vidé.
 *     responses:
 *       200:
 *         description: Événement traité
 *       400:
 *         description: Signature invalide
 *       500:
 *         description: Erreur de traitement (Stripe renverra l'événement)
 */
// Le corps doit rester brut : la vérification de signature porte sur les octets reçus
router.post('/', express.raw({ type: 'application/json' }), handleStripeWebhook);

module.exports = router;
