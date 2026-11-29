import { expect, it } from 'vitest';
import { configFacts, configuredJs } from '../../../src/repomap/js-config.ts';
import { jsFile } from '../../../src/repomap/imports.ts';
import { managedFacts, managedIndex, projectReferences } from '../../../src/repomap/managed-imports.ts';

function resolver(files: Record<string, string>) {
  const entries = Object.entries(files).map(([path, text]) => ({ path, facts: configFacts(path, text) }));
  return configuredJs(entries, path => jsFile(path, candidate => Object.hasOwn(files, candidate)));
}

it('prefers the nearest config, exact alias and first tracked wildcard fallback', () => {
  const resolve = resolver({
    'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["outer/*"]}}}',
    'app/jsconfig.json': '{"extends":"../conf/base"}',
    'conf/base.json': '{"compilerOptions":{"paths":{"@/*":["missing/*","../src/*"],"@/one":["../special"]}}}',
    'outer/one.ts': '', 'outer/two.ts': '', 'src/two.ts': '', 'special.js': '',
  });
  expect(resolve('app/a.js', '@/one')).toBe('special.js');
  expect(resolve('app/a.js', '@/two')).toBe('src/two.ts');
  expect(resolve('b.js', '@/two')).toBe('outer/two.ts');
});

it('omits cyclic aliases, excluded workspace packages, ambiguous targets and invalid manifests', () => {
  const resolve = resolver({
    'tsconfig.json': '{"extends":"./other","compilerOptions":{"paths":{"x":["good"]}}}',
    'other.json': '{"extends":"./tsconfig"}', 'good.ts': '',
    'pnpm-workspace.yaml': 'packages: ["pkg/*", "!pkg/no"]',
    'package.json': '{"imports":{"#yes":"yes"}}',
    'pkg/no/package.json': '{"name":"no"}', 'pkg/no/index.ts': '',
    'pkg/yes/package.json': '{"name":"yes"}', 'pkg/yes/index.ts': '',
    'pkg/dual/package.json': '{"name":"dual","exports":{"import":"./a.js","require":"./b.js"}}',
    'pkg/dual/a.js': '', 'pkg/dual/b.js': '', 'pkg/bad/package.json': '{bad',
  });
  expect(resolve('test.ts', '#yes')).toBe('pkg/yes/index.ts');
  for (const spec of ['x', 'no', 'dual', 'bad']) expect(resolve('test.ts', spec)).toBeUndefined();
});

it('ignores commented project references, type names in strings and ambiguous JVM declarations', () => {
  expect(projectReferences('<Project><!-- <ProjectReference Include="old.csproj"/> --><ProjectReference Include="new.csproj"/></Project>')).toEqual(['reference:new.csproj']);
  expect(managedFacts('cs', 'namespace A; // class Fake\nclass Real { string s = "class Other"; }')).toContain('decl:Real');
  expect(managedFacts('cs', 'namespace A; // class Fake\nclass Real { string s = "class Other"; }')).not.toContain('decl:Other');
  const duplicate = managedFacts('jvm', 'package example; class Thing {}');
  const index = managedIndex(['a','b'].map(dir => ({ path: dir + '/src/main/java/Thing.java', facts: duplicate })));
  expect(index.imports('src/test/kotlin/Scenario.kt', managedFacts('jvm', 'import example.Thing'))).toEqual([]);
});

it('does not treat a namespace name or another namespace’s qualified type as use of the imported type', () => {
  const path = 'Core/Widget.cs';
  const declarations = managedFacts('cs', 'namespace Widget; public class Widget {}');
  const index = managedIndex([{ path, facts: declarations }]);
  const unused = managedFacts('cs', 'using Widget; namespace Checks; class Scenario { Other.Widget value; }');
  expect(index.covered(unused, [path])).toEqual([]);
  const used = managedFacts('cs', 'using Widget; namespace Checks; class Scenario { Widget value; }');
  expect(index.covered(used, [path])).toEqual([path]);
});

it('omits a nested JVM type when code imports it as if it were a package member', () => {
  const path = 'src/main/java/api/Outer.java';
  const index = managedIndex([{ path, facts: managedFacts('jvm', 'package api; public class Outer { class Nested {} }') }]);
  expect(index.imports('src/test/java/Scenario.java', managedFacts('jvm', 'import api.Nested;'))).toEqual([]);
});
