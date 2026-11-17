/**
 * cron 表达式工具（工作流调度与漂移评估共用）
 *
 * 从 scheduler.ts 抽出，避免 mechanism-drift 与 scheduler 之间产生循环依赖。
 */
import { CronExpressionParser } from 'cron-parser';

/** 校验 cron 表达式，合法返回 null，非法返回错误描述 */
export function validateCron(cronExpr: string, timezone = 'UTC'): string | null {
  try {
    CronExpressionParser.parse(cronExpr, { tz: timezone });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'cron 表达式无效';
  }
}

/** 计算 from 之后的下一个触发时间；cron 非法返回 null */
export function computeNextRun(
  cronExpr: string,
  timezone = 'UTC',
  from: Date = new Date(),
): Date | null {
  try {
    const expr = CronExpressionParser.parse(cronExpr, { currentDate: from, tz: timezone });
    return expr.next().toDate();
  } catch {
    return null;
  }
}

/** 预演未来 n 次触发时间（供前端预览） */
export function previewNextRuns(
  cronExpr: string,
  timezone = 'UTC',
  count = 3,
  from: Date = new Date(),
): Date[] {
  try {
    const expr = CronExpressionParser.parse(cronExpr, { currentDate: from, tz: timezone });
    const out: Date[] = [];
    for (let i = 0; i < count; i += 1) out.push(expr.next().toDate());
    return out;
  } catch {
    return [];
  }
}
