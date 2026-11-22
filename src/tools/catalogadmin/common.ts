/**
 * Inputs and constants shared by the catalog authoring tools (SPEC §8.16).
 */
import * as z from 'zod/v4';
import { SYS_ID } from '../../validation/identifiers.js';

/**
 * Any-of roles for the build tools (SPEC §6.2): the union of the roles named by every
 * create/write/delete ACL on the tables they write. Read on the PDI 2026-11-22 (each such ACL
 * names at least one role; some add a script on top). `catalog_item_export` declares none: a
 * read ACL on `sc_cat_item` grants by script alone.
 */
export const CATALOG_ADMIN_ROLES = [
  'catalog_admin',
  'catalog_builder_editor',
  'catalog_editor',
  'catalog_manager',
  'survey_admin',
] as const;

export const updateSetIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .optional()
  .describe(
    'An in-progress update set to make current first (also needs the write tier). Default: the current update set, which must not be the Default one.',
  );
