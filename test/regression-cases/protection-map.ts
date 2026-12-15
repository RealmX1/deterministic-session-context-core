/**
 * 既有 F01–F10 失败挑战夹具（test/failure-challenge-fixtures.test.ts）保护范围登记表。
 * 保持编号冻结不变，方便与新增 R1..Rn 回归样本联合索引。
 */

export const FAILURE_CHALLENGE_PROTECTION_MAP: Readonly<Record<`F${string}`, string>> = {
  F01: "禁止 []、未知协议、全省略 L2 与旧版 v1 空包静默通过发布/校验门禁",
  F02: "外层 exec 完成但内层含非零退出码时，必须恢复全部内层执行事实并阻断伪通过",
  F03: "approve → veto → acknowledgement 后仍阻断执行并报 E_VETO_VIOLATION",
  F04: "树回滚到旧哈希但 epoch 递增时，旧验证回执仍判 stale 并报 E_STALE_RECEIPT",
  F05: "重复 step_update 归并去重且保留全部引用，不兼容终态冲突阻断发布",
  F06: "headless auto-denial 精准归因为 config_allowlist，严禁误判为人类 veto",
  F07: "连续加密推理区间遇用户否决/计划边界断开，绝不跨边界折叠且 0 占位符进 L2",
  F08: "路径安全脱敏保持合法代码路径/标识符逐字节不变、凭据全隐且严格幂等",
  F09: "三层稳定身份在重排/前插/换目录/换匿名化后保持稳定且保留对立证言",
  F10: "跨 HOME/TZ/LC_ALL/staging 重放字节完全一致，并拒绝旧版 v1 .complete.json",
};
