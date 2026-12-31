/**
 * What a person's fields may hold.
 */

import { z } from 'zod';

import { PLATFORMS } from '#config/constants.mjs';

import {
  MAX_PERSON_ALIASES,
  PERSON_DESCRIPTION_MAX,
  PERSON_ROLES,
} from './constants.mjs';
import { membershipList } from './memberships.mjs';
import { permissionsSchema } from './permissions.mjs';

export const platformId = z.string().trim().min(1).max(200);
const identityList = z.array(platformId).max(16);
const roleList = z.array(z.enum(PERSON_ROLES)).min(1).max(4);

const personName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u,
    "letters, digits, spaces, . _ ' - only"
  );
const aliasList = z.array(personName).max(MAX_PERSON_ALIASES);
const description = z.string().trim().max(PERSON_DESCRIPTION_MAX);

export const createSchema = z.strictObject({
  name: personName,
  roles: roleList.optional(),
  groups: membershipList.optional(),
  aliases: aliasList.default([]),
  description: description.default(''),
  permissions: permissionsSchema.nullable().default(null),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).default({}),
  preferDm: z.boolean().default(false),
});

export const updateSchema = z.strictObject({
  name: personName.optional(),
  roles: roleList.optional(),
  groups: membershipList.optional(),
  aliases: aliasList.optional(),
  description: description.optional(),
  permissions: permissionsSchema.nullable().optional(),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).optional(),
  preferDm: z.boolean().optional(),
});
