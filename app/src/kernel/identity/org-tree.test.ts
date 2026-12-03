import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isSelfOrDescendantPath,
  normalizeOrgPath,
  orgChildPath,
  orgRootPath,
  subtreeIds,
  wouldCreateOrgCycle,
} from './org-tree';

test('物化路径：根节点与多级子节点', () => {
  const root = orgRootPath('org-a');
  assert.equal(root, '/org-a/');
  const child = orgChildPath(root, 'org-b');
  assert.equal(child, '/org-a/org-b/');
  const grandchild = orgChildPath(child, 'org-c');
  assert.equal(grandchild, '/org-a/org-b/org-c/');
});

test('物化路径：缺失路径按根节点归一，历史数据可平滑升级', () => {
  assert.equal(normalizeOrgPath(null, 'legacy-team'), '/legacy-team/');
  assert.equal(normalizeOrgPath('', 'legacy-team'), '/legacy-team/');
  assert.equal(normalizeOrgPath('legacy-team', 'legacy-team'), '/legacy-team/');
  assert.equal(normalizeOrgPath('/a/b', 'x'), '/a/b/');
});

test('子树判定：只认完整路径前缀，/a/ 不会匹配 /ab/', () => {
  assert.equal(isSelfOrDescendantPath('/a/', '/a/'), true);
  assert.equal(isSelfOrDescendantPath('/a/b/', '/a/'), true);
  assert.equal(isSelfOrDescendantPath('/a/b/c/', '/a/'), true);
  assert.equal(isSelfOrDescendantPath('/ab/', '/a/'), false);
  assert.equal(isSelfOrDescendantPath('/b/a/', '/a/'), false);
});

test('环检测：不能挂到自己或自己的后代', () => {
  const paths: Record<string, string> = {
    root: '/root/',
    child: '/root/child/',
    grandchild: '/root/child/grandchild/',
    sibling: '/root/sibling/',
  };
  const pathOf = (id: string) => paths[id] ?? null;

  assert.equal(wouldCreateOrgCycle({ nodeId: 'root', newParentId: null, pathOf }), false);
  assert.equal(wouldCreateOrgCycle({ nodeId: 'root', newParentId: 'root', pathOf }), true);
  assert.equal(wouldCreateOrgCycle({ nodeId: 'root', newParentId: 'grandchild', pathOf }), true);
  assert.equal(wouldCreateOrgCycle({ nodeId: 'child', newParentId: 'grandchild', pathOf }), true);
  assert.equal(wouldCreateOrgCycle({ nodeId: 'child', newParentId: 'sibling', pathOf }), false);
  assert.equal(wouldCreateOrgCycle({ nodeId: 'grandchild', newParentId: 'root', pathOf }), false);
});

test('扁平组织行：取出自身与全部后代', () => {
  const rows = [
    { id: 'root', path: '/root/' },
    { id: 'child-a', path: '/root/child-a/' },
    { id: 'child-b', path: '/root/child-b/' },
    { id: 'grandchild', path: '/root/child-a/grandchild/' },
    { id: 'other', path: '/other/' },
    { id: 'legacy', path: null },
  ];
  assert.deepEqual(
    subtreeIds(rows, 'root').sort(),
    ['child-a', 'child-b', 'grandchild', 'root'].sort(),
  );
  assert.deepEqual(subtreeIds(rows, 'child-a').sort(), ['child-a', 'grandchild'].sort());
  assert.deepEqual(subtreeIds(rows, 'legacy'), ['legacy']);
  assert.deepEqual(subtreeIds(rows, 'missing'), []);
});
