// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {versionFields} from '../version.mjs';

test('desktop releases keep one product version with ordered platform builds', () => {
  const builds=['-dev.13','-dev.255','-rc.1','-rc.2','-rc.255',''].map(stage=>versionFields('2.0.0'+stage));
  assert.deepEqual(builds.map(x=>x.mac),['2.0.0d13','2.0.0d255','2.0.0fc1','2.0.0fc2','2.0.0fc255','2.0.0']);
  assert.deepEqual(builds.map(x=>x.revision),[13,255,32769,32770,33023,65535]);
  for (const build of builds) assert.equal(build.base,'2.0.0');
});

test('reject ambiguous, unknown or out-of-range desktop versions', () => {
  for (const bad of ['2.00.0','2.0','2.0.0-rc.0','2.0.0-dev.01','2.0.0-rc.256','2.0.0-rc.1\n',
                     '2.0.0-rc.-1','2.0.0-RC.1','2.100.0','2.0.0+1','2.0.0-beta.1']) {
    assert.throws(()=>versionFields(bad),Error,bad);
  }
});
