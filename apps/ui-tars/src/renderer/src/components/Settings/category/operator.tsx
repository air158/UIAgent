import { useEffect, useRef } from 'react';
import * as z from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';

import { useSetting } from '@renderer/hooks/useSetting';
import { Operator } from '@main/store/types';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@renderer/components/ui/form';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select';
import { Input } from '@renderer/components/ui/input';

const formSchema = z.object({
  operator: z.nativeEnum(Operator),
  remoteDesktopUrl: z.string().optional(),
});

export function OperatorSettings() {
  const { settings, updateSetting } = useSetting();

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      operator: Operator.LocalComputer,
      remoteDesktopUrl: '',
    },
  });

  const initialized = useRef(false);
  const watchedOperator = form.watch('operator');
  const watchedUrl = form.watch('remoteDesktopUrl');

  useEffect(() => {
    if (Object.keys(settings).length && !initialized.current) {
      form.reset({
        operator: settings.operator || Operator.LocalComputer,
        remoteDesktopUrl: settings.remoteDesktopUrl || '',
      });
      initialized.current = true;
    }
  }, [settings, form]);

  useEffect(() => {
    if (!Object.keys(settings).length) return;

    const autoSave = async () => {
      if (watchedOperator && watchedOperator !== settings.operator) {
        updateSetting({ ...settings, operator: watchedOperator });
      }
      if (watchedUrl !== undefined && watchedUrl !== settings.remoteDesktopUrl) {
        updateSetting({ ...settings, remoteDesktopUrl: watchedUrl });
      }
    };
    autoSave();
  }, [watchedOperator, watchedUrl, settings, updateSetting]);

  return (
    <Form {...form}>
      <form className="space-y-8">
        <FormField
          control={form.control}
          name="operator"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Operator</FormLabel>
              <FormDescription>
                Select the operator type the AI agent will use
              </FormDescription>
              <Select onValueChange={field.onChange} value={field.value}>
                <SelectTrigger>
                  <SelectValue placeholder="Select operator" />
                </SelectTrigger>
                <SelectContent>
                  {Object.values(Operator).map((op) => (
                    <SelectItem key={op} value={op}>
                      {op}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormMessage />
            </FormItem>
          )}
        />

        {watchedOperator === Operator.RemoteDesktop && (
          <FormField
            control={form.control}
            name="remoteDesktopUrl"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Remote Desktop URL</FormLabel>
                <FormDescription>
                  URL or IP:port of the remote desktop agent
                  (https://xxx.trycloudflare.com or 192.168.1.100:5800)
                </FormDescription>
                <FormControl>
                  <Input
                    placeholder="https://xxx.trycloudflare.com"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
      </form>
    </Form>
  );
}
