
const { body } = require('express-validator');

/**
 * Champ texte obligatoire de l'adresse de livraison.
 * @param {string} field - Nom du champ dans shippingAddress
 * @param {string} label - Libellé utilisé dans les messages d'erreur
 * @param {number} max - Longueur maximale
 */
const requiredAddressField = (field, label, max) => body(`shippingAddress.${field}`)
    .isString().withMessage(`${label} est obligatoire.`)
    .bail()
    .trim()
    .notEmpty().withMessage(`${label} est obligatoire.`)
    .bail()
    .isLength({ max }).withMessage(`${label} ne doit pas dépasser ${max} caractères.`);

/**
 * Champ texte facultatif de l'adresse de livraison.
 * @param {string} field - Nom du champ dans shippingAddress
 * @param {string} label - Libellé utilisé dans les messages d'erreur
 * @param {number} max - Longueur maximale
 */
const optionalAddressField = (field, label, max) => body(`shippingAddress.${field}`)
    .optional({ values: 'falsy' })
    .isString().withMessage(`${label} est invalide.`)
    .bail()
    .trim()
    .isLength({ max }).withMessage(`${label} ne doit pas dépasser ${max} caractères.`);

/**
 * Création de commande : seuls l'identifiant du paiement Stripe et l'adresse de livraison
 * sont acceptés. Les articles et les montants sont recalculés par le serveur.
 */
const createOrderValidator = [
    body('paymentIntentId')
        .isString().withMessage("L'identifiant du paiement est obligatoire.")
        .bail()
        .matches(/^pi_[A-Za-z0-9]+$/).withMessage("L'identifiant du paiement est invalide."),
    requiredAddressField('firstName', 'Le prénom', 50),
    requiredAddressField('lastName', 'Le nom', 50),
    requiredAddressField('address', "L'adresse", 120),
    requiredAddressField('country', 'Le pays', 60),
    optionalAddressField('city', 'La ville', 80),
    optionalAddressField('postalCode', 'Le code postal', 12)
];

module.exports = { createOrderValidator };
