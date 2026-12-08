// Worker (L0) engine registry. OWNER: orchestrator. Runner engines register via /api/runner/v1/heartbeat.
import type { WorkerEngine } from './types';
import { engine as http_config } from './http_config';
import { engine as email_security } from './email_security';
import { engine as dns_hygiene } from './dns_hygiene';
import { engine as ct_discovery } from './ct_discovery';
import { engine as uptime } from './uptime';

export const WORKER_ENGINES: Record<string, WorkerEngine> = { http_config, email_security, dns_hygiene, ct_discovery, uptime };
