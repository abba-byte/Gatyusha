-- Swarm scouts can now scale with queue demand up to the process safety ceiling.
ALTER TABLE task_swarm_state DROP CONSTRAINT IF EXISTS task_swarm_state_max_scouts_check;
ALTER TABLE task_swarm_state ADD CONSTRAINT task_swarm_state_max_scouts_check CHECK (max_scouts BETWEEN 1 AND 128);
ALTER TABLE task_swarm_state DROP CONSTRAINT IF EXISTS task_swarm_state_total_scouts_check;
ALTER TABLE task_swarm_state ADD CONSTRAINT task_swarm_state_total_scouts_check CHECK (total_scouts BETWEEN 1 AND 128);