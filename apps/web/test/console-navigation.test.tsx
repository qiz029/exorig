import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi } from 'vitest';
import { createInitialDemoDataset } from '../src/api/demoData';
import { I18nProvider } from '../src/i18n/I18nContext';
import {
  filterProjects,
  navigation,
  pageContext,
  type ConsoleTab,
} from '../src/components/consoleNavigation';
import { ConsoleSidebar } from '../src/components/ConsoleSidebar';
import { CommandPalette } from '../src/components/CommandPalette';
import { WorkspaceHome } from '../src/components/WorkspaceHome';

const data = createInitialDemoDataset('tenant-alpha');
const [one, two] = data.projects;
const workspace = data.tenantProfile.name;
const noop = vi.fn();
const sidebar = (active: ConsoleTab, empty = false) =>
  renderToStaticMarkup(
    <I18nProvider initialLocale="zh">
      <ConsoleSidebar
        active={active}
        workspace={workspace}
        projects={empty ? [] : data.projects}
        project={empty ? null : one}
        projectStatus="ready"
        badges={{ studio: 2 }}
        user={{ name: 'Test', email: 'test@example.com', tenant_id: 'tenant-alpha' }}
        budget={data.budget}
        running={0}
        burn={0}
        demo={false}
        mobileOpen={false}
        switchTenant={noop}
        selectProject={noop}
        onNew={noop}
        onNavigate={noop}
        onDocs={noop}
        onClose={noop}
        logout={noop}
      />
    </I18nProvider>,
  );

describe('Console navigation and workspace scope', () => {
  it('only uses a project as the parent for project tools', () => {
    const local = ['studio', 'board', 'repos', 'checkpoints'];
    for (const { id } of navigation) {
      if (id === 'docs') continue;
      const a = pageContext(id, workspace, one.name);
      const b = pageContext(id, workspace, two.name);
      expect(a.item.id).toBe(id);
      expect(a.projectScoped).toBe(local.includes(id));
      expect(a.parent).toBe(local.includes(id) ? one.name : workspace);
      expect(b.parent).toBe(local.includes(id) ? two.name : workspace);
    }
  });

  it('keeps the shared library above and outside the project controls', () => {
    const html = sidebar('assets');
    const global = html.slice(
      html.indexOf('data-scope="workspace"'),
      html.indexOf('data-scope="project"'),
    );
    const project = html.slice(
      html.indexOf('data-scope="project"'),
      html.indexOf('data-scope="account"'),
    );
    expect(global).toContain('共享素材库');
    expect(global).toContain('data-tab="assets" aria-current="page"');
    expect(global).not.toContain('<select');
    expect(project).toContain('切换当前项目');
    expect(project).toContain('任务看板');
    expect(project).not.toContain('共享素材库');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html.slice(html.indexOf('data-scope="account"'))).toContain('用量与账单');
  });

  it('connects the project switcher to a searchable list with one current selection', () => {
    const html = sidebar('studio');
    expect(html).not.toContain('<select');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('popover="auto"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('role="listbox"');
    expect(html.match(/role="option"/g)).toHaveLength(data.projects.length);
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html).toContain('app, assets');
    expect(html).toContain('新建项目');
  });

  it('finds projects by name, slug or repository alias without reordering the sidebar', () => {
    const project = { ...one, name: '万象夜市', slug: 'night-market', description: undefined };
    const list = [two, project];
    expect(filterProjects(list, '夜市')).toEqual([project]);
    expect(filterProjects(list, ' NIGHT-MARKET ')).toEqual([project]);
    expect(filterProjects(list, 'Assets')).toEqual([project]);
    expect(filterProjects(list, 'unmatched')).toEqual([]);
    const all = filterProjects(list, '  ');
    expect(all).toEqual(list);
    all.reverse();
    expect(list[0]).toBe(two);
  });

  it('lets an empty workspace access the library and create a first project', () => {
    const html = sidebar('assets', true);
    expect(html).toContain('创建第一个项目');
    expect(html).toContain('共享素材库');
    expect(html).not.toContain('data-tab="studio"');
    expect(html).not.toContain('data-testid="project-switcher"');
    expect(pageContext('board', workspace).item.id).toBe('projects');
    expect(pageContext('assets', workspace).item.id).toBe('assets');
  });

  it('offers each sidebar destination in the command palette with the same scope', () => {
    const palette = (projectName: string | null) =>
      renderToStaticMarkup(
        <I18nProvider initialLocale="en">
          <CommandPalette
            open
            onOpenChange={noop}
            onNavigateTab={noop}
            onOpenDocs={noop}
            onSpawnMachine={noop}
            onNewProject={noop}
            onCopyCliInstall={noop}
            projectName={projectName}
            workers={[]}
            onInspectWorker={noop}
          />
        </I18nProvider>,
      );
    const full = palette(one.name);
    const empty = palette(null);
    for (const { id, scope } of navigation) {
      const marker = 'command-item-view-' + id + '"';
      expect(full).toContain(marker);
      expect(empty.includes(marker)).toBe(scope !== 'project');
    }
    expect(full).toContain('Shared assets');
    expect(full).toContain('Current project');
  });

  it('shows workspace activity and storage on overview and searchable projects on Projects', () => {
    const home = (view: 'overview' | 'projects') =>
      renderToStaticMarkup(
        <WorkspaceHome
          view={view}
          workspace={workspace}
          status="ready"
          client={null}
          projects={data.projects}
          currentId={two.project_id}
          running={data.workers}
          budget={data.budget}
          onNavigate={noop}
          onOpen={noop}
          onNew={noop}
        />,
      );
    const overview = home('overview');
    const projects = home('projects');
    expect(overview).toContain('One library for all projects in this workspace.');
    expect(overview).toContain('Machine activity');
    expect(overview.indexOf('data-project="' + two.project_id)).toBeLessThan(
      overview.indexOf('data-project="' + one.project_id),
    );
    expect(projects).toContain('Search projects and repositories');
    expect(projects).not.toContain('Machine activity');
    expect(projects.match(/data-project=/g)).toHaveLength(data.projects.length);
  });
});
