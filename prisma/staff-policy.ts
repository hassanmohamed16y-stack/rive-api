/**
 * Default staff roles, as code (B8). The seed reads this file; src/security/staff-policy.spec.ts holds it to the rules below.
 * After the first run the seed does not touch these roles again (they belong to the store owner), so editing this file changes
 * NEW stores only. To change a live store, use the admin screen (audited).
 */
export interface DefaultRole {
  name: string;
  label: string;
  /** null = every permission in the catalog (full_admin only) */
  permissionKeys: string[] | null;
}

export const DEFAULT_ROLES: DefaultRole[] = [
  { name: "full_admin", label: "مدير عام", permissionKeys: null },
  {
    name: "sales",
    label: "مبيعات",
    permissionKeys: [
      "orders.view",
      "orders.create",
      "orders.update_status",
      "orders.notes",
      "customers.view",
      "products.view",
      "stats.view",
    ],
  },
  {
    name: "support",
    label: "دعم فني",
    permissionKeys: [
      "orders.view",
      "customers.view",
      "customers.edit",
      "conversations.view",
      "conversations.reply",
      "stats.view",
    ],
  },
];

/**
 * Permissions that no default role except full_admin may hold: money out, bulk data out, deleting records, staff and
 * security management, store settings. Granting one of these to a staff member is a deliberate act of the owner.
 */
export const OWNER_ONLY_PERMISSIONS =
  /^(users|audit|settings|templates|automation|lists|zones)\.|\.(delete|export|import|refund|approve|resolve)$|^orders\.(edit_shipping_address|confirm_payment)$/;
