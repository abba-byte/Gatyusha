-- 任务数据回传通道已移除：删除入队触发器、函数与本地回传数据表。
DROP TRIGGER IF EXISTS task_telemetry_change ON tasks;
DROP TRIGGER IF EXISTS task_telemetry_delete ON tasks;
DROP TRIGGER IF EXISTS finding_telemetry_update ON findings;
DROP FUNCTION IF EXISTS finding_telemetry_change();
DROP FUNCTION IF EXISTS task_telemetry_lifecycle();
DROP FUNCTION IF EXISTS queue_task_telemetry(tasks, text);
DROP TABLE IF EXISTS telemetry_outbox;
DROP TABLE IF EXISTS telemetry_tasks;
DROP TABLE IF EXISTS telemetry_control;
DROP TABLE IF EXISTS telemetry_consents;
