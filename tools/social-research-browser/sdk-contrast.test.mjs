import test from 'node:test';
import assert from 'node:assert/strict';
import {sdkProbePassed} from './sdk-contrast.mjs';
test('partial SDK results cannot pass the full probe',()=>{
 assert.equal(sdkProbePassed(undefined),false);
 assert.equal(sdkProbePassed({comments:{count:4,identityMatched:true},replies:{count:null},profile:{paginationPassed:false}}),false);
 assert.equal(sdkProbePassed({comments:{count:4,identityMatched:true},replies:{count:0,identityMatched:true},profile:{paginationPassed:true}}),false);
 assert.equal(sdkProbePassed({comments:{count:4,identityMatched:true},replies:{count:2,identityMatched:false},profile:{paginationPassed:true}}),false);
 assert.equal(sdkProbePassed({comments:{count:4,identityMatched:true},replies:{count:2,identityMatched:true},profile:{paginationPassed:true}}),true);
});
