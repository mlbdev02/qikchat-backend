import React from 'react';
import { HugeiconsIcon } from '@hugeicons/react-native';
import * as Icons from '@hugeicons/core-free-icons';
import { FlashList } from '@shopify/flash-list'
import { View, Text, StyleSheet, TouchableOpacity, TextInput, FlatList, ActivityIndicator, Dimensions } from 'react-native';
import { ArrowLeft, Check, ArrowUp } from 'lucide-react-native'
import { router, useLocalSearchParams } from 'expo-router'
import { useCustomAlert } from '@/hooks/alert'

const { width, height } = Dimensions.get('window');

export default function GestureExamplePage() {
  const [icons, seticons] = React.useState([])
  const [loading, setloading] = React.useState(true)
  const [queryArray, setQueryArray] = React.useState([])
  const [queryText, setQueryText] = React.useState('')
  const alert = useCustomAlert()
  
  React.useEffect(() => {
    (() => {
      try {
        for(let x in Icons){
          const obj = { name: x, icon: Icons[x] }
          if(icons.includes(obj)) continue
          seticons((prev) => [...prev, obj])
        }
      } catch (error) {
        console.error(error);
      } finally{
        setloading(false)
      }
    })()
  }, [])
  
  if(loading) return <View style={{
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  }}>
    <ActivityIndicator color='white' size={'large'}/>
  </View>
  
  return (
    <View style={styles.container}>
      <View
        style={{
          backgroundColor: '#1d1d1d',
          width: '100%',
          //padding: 11.5,
          height: 50,
          //justifyContent: 'center',
          paddingHorizontal: 13,
          alignItems: 'center',
          gap: 8,
          borderRadius: 50,
          alignSelf: 'center',
        }} 
        onPress={async () => await handleViber.Medium()}
        className='flex-row '>
        <TouchableOpacity onPress={() => router.back()}>
          <ArrowLeft color='white' strokeWidth={1.8}/>
        </TouchableOpacity>
        <TextInput 
          placeholderTextColor='darkgray' 
          cursorColor={'#6a69fe' }
          selectionColor={'#6a69fe' }
          onChangeText={(e) => setQueryText(e)}
          style={{
            fontSize: 16.5,
            flex: 1,
          }} placeholder={'Name, QikTag...'}
        />
        <TouchableOpacity onPress={() => setQueryArray(() => {
          const arr = icons.filter((elem) => elem.name?.toLowerCase()?.includes(queryText?.toLowerCase()))
          return arr
        })}>
          <Text style={{
            color: 'white',
          }}>Search</Text>
        </TouchableOpacity>
      </View>
      <FlashList 
        data={queryArray?.length? queryArray : icons}
        numColumns={4}
        style={{
          flex: 1,
          width: '100%',
        }}
        renderItem={({item, index}) => (
          <TouchableOpacity onPress={() => alert(null, item.name)} style={{
            height: width / 4,
            width: width / 4,
            alignItems: 'center',
            justifyContent: 'center',
          }}>
            <HugeiconsIcon size={35} icon={item.icon} color='white'/>
            <Text numberOfLines={1} style={{
              color: 'white',
              display: 'none',
            }}>{item.name}</Text>
          </TouchableOpacity>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0a0a0a',
    alignItems: 'center',
  },
});