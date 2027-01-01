// The prompt, the one-shot request and the evidence reader share one approval boundary.
import {hash} from './projects.mjs'

export function finalApproval({run,ticket,approvalMode,repository,candidate,evidence,usage,preview}){
  const {root,project,branch,base,snapshot}=repository
  const operation={type:'create-local-commit',project,branch,base,files:candidate.files,push:false,write:!!preview}
  const tree={version:1,run,ticket,approvalMode,repository,candidate,evidence,usage,operation,preview}
  const seal=hash(JSON.stringify(tree))
  const reason=[
    preview?'最终交付审批：仅在已授权临时 Git 仓库创建一个本地提交，核验后关闭原票。不推送、不部署。':
      '最终交付审批：仅记录一份本地交付请求，不写业务仓库、不合并、不推送。',
    '仓库 '+root+' ('+project+')',
    '分支 '+branch,
    '基线 '+base+' / 快照 '+snapshot,
    '候选 SHA-256 '+candidate.digest,
    '实际差异文件 '+candidate.files.join(', ')+'：',
    ...(preview?['Git 提交差异 SHA-256 '+hash(preview.diff)+' · 树 '+preview.tree,preview.diff]:[candidate.patch]),
    '验证证据 verification.json SHA-256 '+evidence.verification,
    '评审证据 review.json SHA-256 '+evidence.review+' · 结论 '+evidence.verdict+' · 覆盖 '+evidence.coverage+' · 局限 '+evidence.limitations,
    '测试证据 '+JSON.stringify(evidence.summary),
    '用量 累计 '+(usage.total??'待对账')+' / '+usage.cap+' Token · Pi '+usage.pi+' · PTC '+usage.ptc+
      ' · Codex '+usage.codex+' · 自测 '+usage.selfTestRounds+' 轮 · 正式返工 '+usage.formalReworks+' 次',
    '本地操作 '+JSON.stringify(operation),
    '确认摘要 '+seal+'（拒绝、超时、旧摘要、基线/证据变化或重复确认均不交付）'
  ].join('\n')
  return {request:{...tree,seal},reason}
}

export function matchesApproval({seal,...tree},{digest,base,verification,review}){
  return seal===hash(JSON.stringify(tree))&&tree.candidate?.digest===digest&&tree.repository?.base===base&&
    tree.evidence?.verification===verification&&tree.evidence?.review===review
}
