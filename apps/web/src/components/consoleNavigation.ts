import type { Project } from '../types/exorig';
import {
  LayoutDashboard,
  Folders,
  Boxes,
  Globe,
  Cable,
  Sparkles,
  ClipboardList,
  FolderGit2,
  Flag,
  Wallet,
  Sliders,
  BookOpen,
} from 'lucide-react';

export const scopes = {
  workspace: ['Workspace', '工作空间'],
  project: ['Current project', '当前项目'],
  account: ['Account', '账户'],
} as const;

export type Scope = keyof typeof scopes;

export const navigation = [
  {
    id: 'overview',
    scope: 'workspace',
    label: ['Overview', '总览'],
    icon: LayoutDashboard,
    keywords: 'dashboard fleet usage 总览 运行概况',
  },
  {
    id: 'projects',
    scope: 'workspace',
    label: ['Projects', '全部项目'],
    icon: Folders,
    keywords: 'all projects switch 切换 项目列表',
  },
  {
    id: 'assets',
    scope: 'workspace',
    label: ['Shared assets', '共享素材库'],
    icon: Boxes,
    keywords: 'shared assets library models textures 素材库 模型 贴图',
  },
  {
    id: 'showcase',
    scope: 'workspace',
    label: ['Showcase', '公开展示'],
    icon: Globe,
    keywords: 'public media releases devlog portfolio site design theme 公开展示 主页 空间设计 装扮 画廊 主题 媒体 版本 动态',
  },
  {
    id: 'connectors',
    scope: 'workspace',
    label: ['Tools & connectors', '工具集成'],
    icon: Cable,
    keywords: 'tools proxy secrets api mcp 工具代理 连接器 密钥',
  },
  {
    id: 'studio',
    scope: 'project',
    label: ['Studio', '工作室'],
    icon: Sparkles,
    keywords: 'workers fleet artifacts agents 集群 产物 智能体',
  },
  {
    id: 'board',
    scope: 'project',
    label: ['Board', '任务看板'],
    icon: ClipboardList,
    keywords: 'tasks foreman review round 任务 总控 审核 轮次',
  },
  {
    id: 'repos',
    scope: 'project',
    label: ['Repos', '代码仓库'],
    icon: FolderGit2,
    keywords: 'git github branch 仓库 分支',
  },
  {
    id: 'checkpoints',
    scope: 'project',
    label: ['Checkpoints', '里程碑'],
    icon: Flag,
    keywords: 'snapshots git pr export 检查点 快照 导出',
  },
  {
    id: 'billing',
    scope: 'account',
    label: ['Usage & billing', '用量与账单'],
    icon: Wallet,
    keywords: 'budget costs usage 消费 预算 成本',
  },
  {
    id: 'settings',
    scope: 'account',
    label: ['Settings', '设置'],
    icon: Sliders,
    keywords: 'settings credentials invites 设置 账号 邀请',
  },
  {
    id: 'docs',
    scope: 'account',
    label: ['Docs & CLI', '文档与 CLI'],
    icon: BookOpen,
    keywords: 'docs cli install mcp help 文档 帮助 指南',
  },
] as const;

const tabs = navigation.filter((entry) => entry.id !== 'docs');
export type ConsoleTab = (typeof tabs)[number]['id'];

export function pageContext(tab: ConsoleTab, workspace: string, project?: string) {
  const requested = tabs.find((entry) => entry.id === tab)!;
  const item =
    requested.scope === 'project' && !project
      ? tabs.find((entry) => entry.id === 'projects')!
      : requested;
  const projectScoped = item.scope === 'project';
  return { item, projectScoped, parent: projectScoped && project ? project : workspace };
}

export function filterProjects(projects: Project[], query: string) {
  const needle = query.trim().toLowerCase();
  return projects.filter(
    (p) =>
      !needle ||
      [p.name, p.slug, p.description, ...p.repos.map((r) => r.alias)]
        .join(' ')
        .toLowerCase()
        .includes(needle),
  );
}
