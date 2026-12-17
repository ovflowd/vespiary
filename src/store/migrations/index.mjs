import * as initial from './001_initial.mjs';
import * as accountCooldown from './002_account_cooldown.mjs';

/** @import { Migration } from '../types.d.ts' */

/** @type {Migration[]} */
export const MIGRATIONS = [initial, accountCooldown];
