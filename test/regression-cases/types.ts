export interface RegressionCase {
  id: `R${number}`;
  /** 一句话说明本样本长期保护什么语义不变式。 */
  protects: string;
  origin: "observed_then_handwritten" | "designed";
  /** 在该历史提交上必须复现失败（已知缺陷锚点）。 */
  knownBadRevision: string | null;
  /** 内含可证伪的语义断言；只收手写最小合成输入，严禁放真实或匿名化转录。 */
  run(): void;
}
