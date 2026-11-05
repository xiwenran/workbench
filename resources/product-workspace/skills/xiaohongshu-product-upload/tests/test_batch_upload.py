"""离线批次回归，模拟原 CLI 的真实回执结构，不访问平台。"""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'runtime'))
import batch_upload as batch
from product_state import ProductLock, atomic_json, canonical


class BatchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        self.manifest = {'schema_version':1,'batch_id':'fixture','jobs':[]}
        for name in ('a','b'):
            atomic_json(self.work/(name+'-config.json'),{'shop_name':name,'window_id':'window-'+name,
                        'product_record':'product-record-'+name,'product_id':'product-'+name})
            atomic_json(self.work/(name+'-input.json'),{'skus':[{'record_id':'sku-'+name,
                        'name':'新规格'+name,'kind':'single_ppt','price':'19.90','inventory':1000}]})
            self.manifest['jobs'].append({'id':name,'config':name+'-config.json','input':name+'-input.json',
                                         'run':'promotion-integration/browser/run-'+name,'without_spec_images':True})
        self.save_manifest()
        self.calls = []

    def save_manifest(self):
        atomic_json(self.work/'batch.json',self.manifest)

    def call(self, phase, runner=None, apply=False):
        return batch.run_batch(self.work,'batch.json',phase,apply=apply,runner=runner or self.success)

    def success(self, cli, work, job, recover):
        self.calls.append((job['id'],recover))
        run = Path(job['run'])
        ready = json.loads(Path(job['input']).read_text())['skus']
        plan = {'product_id':job['product_id'],'shop_name':job['shop_name'],'ready':ready,
                'spec_images':not job['without_spec_images']}
        checkpoint = {'stage':'verified','saved':True,
                      'fingerprint':hashlib.sha256(canonical(plan).encode()).hexdigest(),
                      'mapping':[{'record_id':s['record_id'],'platform_sku_id':'platform-'+s['record_id']} for s in ready]}
        atomic_json(run/'new-sku-plan.json',plan)
        atomic_json(run/'sku-checkpoint.json',checkpoint)
        atomic_json(run/('recovery-result.json' if recover else 'result.json'),{'stage':'verified','saved':True})
        return 0

    def test_plan_and_status_are_local_and_do_not_claim_platform_check(self):
        runner=Mock(side_effect=AssertionError('不应调用原 CLI'))
        self.assertFalse(self.call('plan',runner)['complete'])
        result=self.call('status',runner)
        self.assertFalse(result['live_platform_checked'])
        runner.assert_not_called()

    def test_rerun_only_recovers_verified_jobs_never_commits_twice(self):
        self.call('plan')
        first=self.call('run',apply=True)
        self.assertEqual(first['new_saved'],2)
        self.assertEqual(self.calls,[('a',False),('b',False)])
        self.calls=[]
        second=self.call('run',apply=True)
        self.assertTrue(second['complete'])
        self.assertEqual(self.calls,[('a',True),('b',True)])

    def test_failed_shop_does_not_block_other_shop(self):
        self.call('plan')
        def runner(cli,work,job,recover):
            if job['id']=='a':return 2
            return self.success(cli,work,job,recover)
        result=self.call('run',runner,apply=True)
        self.assertEqual(result['jobs']['a']['stage'],'needs_reconcile')
        self.assertEqual(result['jobs']['b']['stage'],'verified')
        self.assertFalse(result['complete'])

    def test_paused_job_never_invokes_child(self):
        self.manifest['jobs'][0]['enabled']=False;self.save_manifest()
        self.call('plan');result=self.call('run',apply=True)
        self.assertEqual(self.calls,[('b',False)])
        self.assertEqual(result['jobs']['a']['stage'],'paused')

    def test_paused_product_with_no_confirmed_target_needs_no_config(self):
        self.manifest['jobs'][0]={'id':'high-paused','enabled':False}
        self.save_manifest();self.call('plan')
        result=self.call('run',apply=True)
        self.assertEqual(self.calls,[('b',False)])
        self.assertEqual(result['jobs']['high-paused']['stage'],'paused')

    def test_input_change_refuses_frozen_batch(self):
        self.call('plan')
        atomic_json(self.work/'a-input.json',{'skus':[{'record_id':'changed'}]})
        with self.assertRaisesRegex(ValueError,'变化'):
            self.call('run',apply=True)
        self.assertEqual(self.calls,[])

    def test_change_during_first_job_stops_second_before_child(self):
        self.call('plan')
        def runner(cli,work,job,recover):
            result=self.success(cli,work,job,recover)
            atomic_json(self.work/'b-input.json',{'skus':[{'record_id':'changed'}]})
            return result
        result=self.call('run',runner,apply=True)
        self.assertEqual(self.calls,[('a',False)])
        self.assertEqual(result['jobs']['b']['stage'],'needs_reconcile')

    def test_recover_is_readonly_and_does_not_start_fresh_job(self):
        self.call('plan');self.success(None,self.work,batch.build_plan(self.work,'batch.json')['jobs'][0],False)
        self.calls=[]
        result=self.call('recover')
        self.assertEqual(self.calls,[('a',True)])
        self.assertEqual(result['jobs']['b']['stage'],'pending')

    def test_timeout_is_not_retried_and_other_job_continues(self):
        self.call('plan')
        def runner(cli,work,job,recover):
            if job['id']=='a':raise subprocess.TimeoutExpired('fixture',1800)
            return self.success(cli,work,job,recover)
        result=self.call('run',runner,apply=True)
        self.assertEqual(self.calls,[('b',False)])
        self.assertEqual(result['jobs']['a']['stage'],'needs_reconcile')

    def test_existing_unsubmitted_scene_without_checkpoint_is_not_refilled(self):
        self.call('plan')
        run=self.work/self.manifest['jobs'][0]['run'];run.mkdir(parents=True)
        (run/'partial.json').write_text('{}')
        result=self.call('run',apply=True)
        self.assertEqual(self.calls,[('b',False)])
        self.assertEqual(result['jobs']['a']['stage'],'needs_reconcile')

    def test_running_intent_survives_crash_before_child_created_run(self):
        self.call('plan')
        path=self.work/'runs/batches/fixture/state.json';state=json.loads(path.read_text())
        state['jobs']['a']['stage']='running';atomic_json(path,state)
        result=self.call('run',apply=True)
        self.assertEqual(self.calls,[('b',False)])
        self.assertEqual(result['jobs']['a']['stage'],'needs_reconcile')

    def test_scope_and_unique_binding_are_required_even_when_child_exits_zero(self):
        self.call('plan')
        def runner(cli,work,job,recover):
            self.success(cli,work,job,recover)
            path=Path(job['run'])/'new-sku-plan.json';plan=json.loads(path.read_text())
            plan['product_id']='foreign';atomic_json(path,plan)
            return 0
        result=self.call('run',runner,apply=True)
        self.assertEqual(result['new_saved'],0)
        self.assertTrue(all(v['stage']=='needs_reconcile' for v in result['jobs'].values()))

    def test_apply_required_and_recovery_cannot_accept_apply(self):
        with self.assertRaises(ValueError):self.call('run')
        with self.assertRaises(ValueError):self.call('recover',apply=True)
        self.assertEqual(self.calls,[])

    def test_batch_lock_blocks_second_controller(self):
        self.call('plan')
        with ProductLock(self.work/'runs/locks','batch','fixture'):
            with self.assertRaises(RuntimeError):self.call('run',apply=True)
        self.assertEqual(self.calls,[])

    def test_invalid_duplicates_and_escaping_paths_are_rejected(self):
        for change in ('duplicate-id','duplicate-run','escape','bool','unknown'):
            with self.subTest(change=change):
                original=deepcopy(self.manifest)
                if change=='duplicate-id':self.manifest['jobs'][1]['id']='a'
                if change=='duplicate-run':self.manifest['jobs'][1]['run']=self.manifest['jobs'][0]['run']
                if change=='escape':self.manifest['jobs'][1]['run']='../outside'
                if change=='bool':self.manifest['jobs'][1]['enabled']='false'
                if change=='unknown':self.manifest['jobs'][1]['command']='arbitrary'
                self.save_manifest()
                with self.assertRaises(ValueError):self.call('plan')
                self.manifest=original
        self.save_manifest()

    def test_child_recovery_has_no_input_or_write_arguments(self):
        job=batch.build_plan(self.work,'batch.json')['jobs'][0]
        with patch.object(batch.subprocess,'run',return_value=Mock(returncode=0)) as run:
            batch.execute_child(Path('/fixture/upload.py'),self.work,job,True)
        args=run.call_args.args[0]
        self.assertNotIn('--input',args);self.assertNotIn('--without-spec-images',args)
        self.assertEqual(args[args.index('--mode')+1],'recover')
        self.assertEqual(run.call_args.kwargs['timeout'],1800)

    def test_plan_and_status_use_actual_entry_without_remote_process(self):
        cli=Path(__file__).resolve().parents[1]/'scripts/upload.py'
        for phase in ('plan','status'):
            result=subprocess.run([sys.executable,'-B',str(cli),'batch','--workdir',str(self.work),
                                   '--manifest','batch.json','--phase',phase],capture_output=True,text=True,timeout=10)
            self.assertEqual(result.returncode,0,result.stderr)
            payload=json.loads(result.stdout)
            self.assertFalse(payload['live_platform_checked'])
            self.assertEqual(payload['new_saved'],0)

    def test_child_failure_does_not_claim_live_platform_verified(self):
        self.call('plan')
        result=self.call('run',runner=lambda *args:2,apply=True)
        self.assertFalse(result['live_platform_checked'])


if __name__=='__main__':unittest.main()
