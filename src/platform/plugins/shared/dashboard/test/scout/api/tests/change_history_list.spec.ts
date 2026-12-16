/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { randomUUID } from 'crypto';
import type { ApiClientFixture, SamlAuth } from '@kbn/scout';
import { tags } from '@kbn/scout';
import { expect } from '@kbn/scout/api';
import { apiTest, COMMON_HEADERS, DASHBOARD_API_PATH } from '../fixtures';

type ApiClient = ApiClientFixture;

interface HistoryItem {
  id: string;
  action: string;
  isCurrent: boolean;
  timestamp: string;
  actor: { name: string; id?: string };
  comment?: string;
  metadata: { version: number };
}

const HISTORY_PATH = 'internal/dashboard/change_history';
// Longest a write is expected to take to become searchable on every shard copy
const HISTORY_SEARCHABLE_TIMEOUT = 30_000;

apiTest.describe('dashboard change history - list', { tag: tags.stateful.classic }, () => {
  const runId = randomUUID();
  const spaceId = `history-list-${runId}`;
  // dashboard ids are globally unique, so they need a per-run suffix as well
  const dashboardId = `history-list-dashboard-${runId}`;
  const titles = ['Version one', 'Version two', 'Version three', 'Version four', 'Version five'];

  const editor = {
    elasticsearch: { cluster: [] },
    kibana: [{ base: [], feature: { dashboard_v2: ['all'] }, spaces: [spaceId] }],
  };
  let samlAuth: SamlAuth;

  apiTest.beforeAll(async ({ apiServices, apiClient, samlAuth: saml }) => {
    samlAuth = saml;
    await apiServices.spaces.create({ id: spaceId, name: spaceId });

    for (const [index, title] of titles.entries()) {
      const saved = await apiClient.put(
        `s/${spaceId}/${DASHBOARD_API_PATH}/${dashboardId}`,
        await requestOptions({ title })
      );
      expect(saved).toHaveStatusCode(index === 0 ? 201 : 200);
    }

    await listCompleteHistory(apiClient);
  });

  apiTest.afterAll(async ({ apiServices }) => {
    await apiServices.spaces.delete(spaceId);
  });

  const requestOptions = async (body?: Record<string, unknown>) => ({
    headers: { ...COMMON_HEADERS, ...(await samlAuth.asInteractiveUser(editor)).cookieHeader },
    responseType: 'json' as const,
    ...(body ? { body } : {}),
  });

  const listHistory = async (apiClient: ApiClient, query = '') =>
    apiClient.get(`s/${spaceId}/${HISTORY_PATH}/${dashboardId}${query}`, await requestOptions());

  /**
   * Reads the history until the whole list is searchable. Events are indexed without waiting for
   * a refresh, and on a deployment with replicas a search can hit a shard copy that has not
   * refreshed yet, so a single read can come back short even after a longer one succeeded.
   */
  const listCompleteHistory = async (apiClient: ApiClient, query = '') => {
    // assigned by the first poll, which runs before the assertion resolves
    let response!: Awaited<ReturnType<typeof listHistory>>;
    await expect
      .poll(
        async () => {
          response = await listHistory(apiClient, query);
          return response.body.total;
        },
        { timeout: HISTORY_SEARCHABLE_TIMEOUT }
      )
      .toBe(titles.length);
    return response;
  };

  apiTest(
    'lists every version, newest first, with the current one flagged',
    async ({ apiClient }) => {
      const response = await listCompleteHistory(apiClient);
      expect(response).toHaveStatusCode(200);

      const { total, items } = response.body as { total: number; items: HistoryItem[] };
      expect(total).toBe(titles.length);
      expect(items.map((item) => item.metadata.version)).toStrictEqual([5, 4, 3, 2, 1]);
      expect(items.map((item) => item.isCurrent)).toStrictEqual([true, false, false, false, false]);
      expect(items.map((item) => item.action)).toStrictEqual([
        'dashboard_update',
        'dashboard_update',
        'dashboard_update',
        'dashboard_update',
        'dashboard_create',
      ]);
      for (const item of items) {
        expect(typeof item.actor.name).toBe('string');
        expect(Number.isNaN(Date.parse(item.timestamp))).toBe(false);
      }
    }
  );

  apiTest('pages through history with page and per_page', async ({ apiClient }) => {
    const first = await listCompleteHistory(apiClient, '?page=1&per_page=2');
    const second = await listCompleteHistory(apiClient, '?page=2&per_page=2');
    const last = await listCompleteHistory(apiClient, '?page=3&per_page=2');
    const beyond = await listCompleteHistory(apiClient, '?page=4&per_page=2');

    for (const response of [first, second, last, beyond]) {
      expect(response).toHaveStatusCode(200);
      // the total is the size of the whole history, not of the page
      expect(response.body.total).toBe(titles.length);
    }
    const versions = (response: { body: { items: HistoryItem[] } }) =>
      response.body.items.map((item) => item.metadata.version);
    expect(versions(first)).toStrictEqual([5, 4]);
    expect(versions(second)).toStrictEqual([3, 2]);
    expect(versions(last)).toStrictEqual([1]);
    expect(versions(beyond)).toStrictEqual([]);
    // only the page holding the newest version flags it as current
    expect(first.body.items[0].isCurrent).toBe(true);
    expect(second.body.items.some((item: HistoryItem) => item.isCurrent)).toBe(false);
  });

  apiTest('rejects invalid query parameters', async ({ apiClient }) => {
    expect(await listHistory(apiClient, '?page=not-a-number')).toHaveStatusCode(400);
    expect(await listHistory(apiClient, '?per_page=not-a-number')).toHaveStatusCode(400);
    // the query is strict, so unknown parameters are rejected rather than ignored
    expect(await listHistory(apiClient, '?unknown=1')).toHaveStatusCode(400);
  });
});
