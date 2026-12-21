/**
 * @file stripeClient.js
 * @description Client Stripe unique, partagé par toute l'application.
 * Isolé dans son propre module pour pouvoir être remplacé par un mock dans les tests
 * (aucun appel réseau vers Stripe pendant les tests).
 */

const Stripe = require('stripe');
const config = require('../config');

module.exports = Stripe(config.stripe_st_key);
