# 多站分辨率协商的标签样式接续

仓库提供本地演练的合成资料与 Node.js 22 资料检查入口。

## 资料协议

固定架见 `(rack,slot,short)`，便携 P 除 `short` 也可见装在实体上的 `adapter`。便携 Q 只见 `short`。新站按 `(detail,styleRevision)` 校验旧收据。`styleApplied` 与 `adapterAttached` 是设备实施回证，调度或旧确认不替代。

slot 的证据仅在实物仍在对应槽位时成立。空闲码 `8` 可为 B 改版，须等采用回证；出于跨站兼容，改版后的新站复借需 `styleAccepted` 才算受理。可拆转接标记使 P 能离架确认 B，Q 仍只支持普通短点阵。转接标记 K 是旧站所有，移交南站之前需要物理拆下并交回旧站。

`control` 包含旧版重传和离架风险；旧站借用权和新站样式接受权是两个主体发出，不能靠猜测补齐。

## 启动资料检查

在项目目录依次运行以下命令。测试覆盖输入目录、可移植启动与格式错误。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

## 现场接口

参见 [现场模拟器接口](field-link.md)。两台设备各用独立的状态文件，各自的上报资料及沿用的下游单据字段位于 `inputs/`。`npm test` 包含模拟器回环测试。
